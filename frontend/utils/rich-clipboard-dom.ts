/**
 * Clopen content on the clipboard — the half that touches the DOM.
 *
 * Builds payloads from a note's nodes and from a selection in the chat,
 * writes them, and turns a file in a payload back into bytes. The format
 * itself is described in `rich-clipboard.ts`.
 */

import { resolveNoteImageUrl } from '$frontend/stores/features/notes.svelte';
import { copyFormats } from '$frontend/utils/clipboard';
import { fetchStoredAttachment } from '$frontend/utils/attachment-upload';
import { effectiveMimeType } from '$frontend/utils/file-type';
import ws from '$frontend/utils/ws';
import { isReferenceKind, referenceDocument } from '$shared/utils/context-document';
import { debug } from '$shared/utils/logger';
import {
	CLIP_TYPE,
	clipNoteHtml,
	clipPlainText,
	imagePlaceholder,
	isImageItem,
	isReachable,
	itemLabel,
	itemPlaceholder,
	LEGACY_NOTE_CLIP_TYPE,
	parseClipPayload,
	parseLegacyNotePayload,
	type ClipItem,
	type ClipPayload,
	type ClipSource
} from './rich-clipboard';

interface MarkdownContext {
	listDepth: number;
}

/** `**text**` around the words, leaving the spaces outside the markers. */
function wrapInline(text: string, mark: string): string {
	const trimmed = text.trim();
	if (!trimmed) return text;
	const lead = text.match(/^\s*/)?.[0] ?? '';
	const trail = text.match(/\s*$/)?.[0] ?? '';
	return `${lead}${mark}${trimmed}${mark}${trail}`;
}

function isLine(node: Node): node is HTMLElement {
	return node.nodeType === Node.ELEMENT_NODE && (node as HTMLElement).tagName.toLowerCase() === 'div';
}

/**
 * The editor makes a `<div>` per line, its first line often bare text: a line
 * starts on a fresh line and ends one, so two lines are one line break apart
 * and an empty line (`<div><br></div>`) is a blank one.
 */
function renderChildren(node: Node, ctx: MarkdownContext): string {
	let out = '';
	for (const child of Array.from(node.childNodes)) {
		if (isLine(child)) {
			if (out && !out.endsWith('\n')) out += '\n';
			const inner = renderChildren(child, ctx);
			out += inner.endsWith('\n') ? inner : `${inner}\n`;
		} else {
			out += renderNode(child, ctx);
		}
	}
	return out;
}

function renderList(list: HTMLElement, ordered: boolean, ctx: MarkdownContext): string {
	const indent = '  '.repeat(ctx.listDepth);
	const lines: string[] = [];
	let number = 1;
	for (const child of Array.from(list.children)) {
		if (child.tagName.toLowerCase() !== 'li') continue;
		const content = renderChildren(child, { listDepth: ctx.listDepth + 1 })
			.replace(/\n{2,}/g, '\n')
			.trim();
		const checked = child.getAttribute('data-checked');
		const box = checked === null ? '' : checked === 'true' ? '[x] ' : '[ ] ';
		lines.push(`${indent}${ordered ? `${number++}. ` : '- '}${box}${content}`);
	}
	return lines.join('\n');
}

function renderNode(node: Node, ctx: MarkdownContext): string {
	if (node.nodeType === Node.TEXT_NODE) {
		return (node.textContent ?? '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ');
	}
	if (node.nodeType !== Node.ELEMENT_NODE) return '';

	const element = node as HTMLElement;
	const tag = element.tagName.toLowerCase();
	const inner = () => renderChildren(element, ctx);

	switch (tag) {
		case 'h1':
		case 'h2':
		case 'h3':
		case 'h4':
		case 'h5':
		case 'h6':
			return `\n\n${'#'.repeat(Number(tag[1]))} ${inner().trim()}\n\n`;
		case 'p':
			return `\n\n${inner().trim()}\n\n`;
		case 'br':
			return '\n';
		case 'strong':
		case 'b':
			return wrapInline(inner(), '**');
		case 'em':
		case 'i':
			return wrapInline(inner(), '*');
		case 's':
		case 'del':
		case 'strike':
			return wrapInline(inner(), '~~');
		case 'code': {
			const text = element.textContent ?? '';
			return text ? `\`${text}\`` : '';
		}
		case 'pre':
			return `\n\n\`\`\`\n${(element.textContent ?? '').replace(/\n$/, '')}\n\`\`\`\n\n`;
		case 'a': {
			const text = inner().trim();
			const href = element.getAttribute('href');
			return href && href !== text ? `[${text || href}](${href})` : text;
		}
		case 'ul':
		case 'ol': {
			const list = renderList(element, tag === 'ol', ctx);
			return ctx.listDepth > 0 ? `\n${list}\n` : `\n\n${list}\n\n`;
		}
		case 'blockquote':
			return `\n\n${inner()
				.trim()
				.split('\n')
				.map((line) => `> ${line}`)
				.join('\n')}\n\n`;
		case 'hr':
			return '\n\n---\n\n';
		case 'img': {
			const ref = element.getAttribute('data-clip-ref');
			// In the line it sits in: beside words it stays beside them.
			return ref ? imagePlaceholder(ref, element.getAttribute('alt') ?? '') : '';
		}
		case 'script':
		case 'style':
			return '';
		default:
			return inner();
	}
}

/** Markdown of the editor's HTML, images as placeholders by `data-clip-ref`. */
export function htmlToMarkdown(root: Node): string {
	return renderChildren(root, { listDepth: 0 })
		.replace(/[ \t]+\n/g, '\n')
		.replace(/\n (?=\S)/g, '\n')
		.replace(/\n{3,}/g, '\n\n')
		.trim();
}


/**
 * The payload for some of a note — a selection's fragment — or all of it.
 *
 * Works on a copy: the editor's own nodes are never touched. An image with
 * neither a stored id nor a live preview has nothing to hand over and is left
 * out rather than pasted as a broken reference.
 */
export function buildNotePayload(source: DocumentFragment | HTMLElement, title: string | null = null): ClipPayload {
	const host = document.createElement('div');
	if (source instanceof DocumentFragment) host.appendChild(source.cloneNode(true));
	else host.innerHTML = source.innerHTML;

	const items: ClipItem[] = [];
	for (const node of Array.from(host.querySelectorAll('img'))) {
		const img = node as HTMLImageElement;
		const imageId = img.getAttribute('data-image-id');
		const rawSrc = img.getAttribute('src');
		const src = rawSrc?.startsWith('blob:') ? rawSrc : null;
		if (!imageId && !src) {
			img.remove();
			continue;
		}
		const ref = String(items.length + 1);
		const name = img.getAttribute('alt') || `image-${ref}.png`;
		const mediaType = effectiveMimeType(name, '');
		items.push({
			ref,
			name,
			mediaType: mediaType.startsWith('image/') ? mediaType : 'image/png',
			...(imageId && { imageId }),
			...(src && { src })
		});
		img.setAttribute('data-clip-ref', ref);
		img.removeAttribute('src');
		img.removeAttribute('data-pending-id');
		img.removeAttribute('title');
		img.classList.remove('ring-2', 'ring-violet-500');
		if (!img.getAttribute('class')) img.removeAttribute('class');
	}

	return { version: 2, origin: 'note', title, markdown: htmlToMarkdown(host), html: host.innerHTML, items };
}

// ── For apps outside Clopen ──────────────────────────────────

/** Pictures embedded in the HTML other apps get, all together, at most. */
const EMBED_BUDGET_CHARS = 14 * 1024 * 1024; // ≈ 10 MB of image bytes as base64

/** An image already shown on this page, decoded — the only kind a copy can read on the spot. */
function loadedImage(src: string): HTMLImageElement | null {
	for (const img of Array.from(document.images)) {
		if ((img.currentSrc === src || img.getAttribute('src') === src) && img.complete && img.naturalWidth > 0) return img;
	}
	return null;
}

function rasterize(img: HTMLImageElement): string | null {
	try {
		const canvas = document.createElement('canvas');
		canvas.width = img.naturalWidth;
		canvas.height = img.naturalHeight;
		const context = canvas.getContext('2d');
		if (!context) return null;
		context.drawImage(img, 0, 0);
		return canvas.toDataURL('image/png');
	} catch {
		return null;
	}
}

/**
 * An image as a `data:` URL, when its bytes are at hand right now. A copy
 * event cannot wait for a download, so a picture neither held inline nor on
 * screen is named instead.
 */
function embeddableImage(item: ClipItem): string | null {
	if (!isImageItem(item)) return null;
	if (item.data) return `data:${item.mediaType};base64,${item.data}`;
	const shown = item.src ? loadedImage(item.src) : null;
	return shown ? rasterize(shown) : null;
}

/** The HTML apps outside Clopen get: pictures embedded where possible, the rest named. */
export function externalHtml(payload: ClipPayload): string {
	// A document of its own, so nothing put in it starts loading.
	const doc = document.implementation.createHTMLDocument('');
	const host = doc.createElement('div');
	host.innerHTML = payload.html;
	const items = new Map(payload.items.map((item) => [item.ref, item]));
	let budget = EMBED_BUDGET_CHARS;
	for (const node of Array.from(host.querySelectorAll('img[data-clip-ref]'))) {
		const img = node as HTMLImageElement;
		const item = items.get(img.getAttribute('data-clip-ref') ?? '');
		const url = item ? embeddableImage(item) : null;
		if (url && url.length <= budget) {
			budget -= url.length;
			img.setAttribute('src', url);
			img.removeAttribute('data-clip-ref');
		} else {
			img.replaceWith(doc.createTextNode(itemLabel(item, img.getAttribute('alt') ?? '')));
		}
	}
	return host.innerHTML;
}

// ── Writing and reading ──────────────────────────────────────

/** Every format a copy carries, keyed by clipboard type. */
export function clipFormats(payload: ClipPayload): Record<string, string> {
	const text = clipPlainText(payload);
	return {
		'text/plain': payload.title?.trim() ? `# ${payload.title.trim()}\n\n${text}` : text,
		'text/html': externalHtml(payload),
		[CLIP_TYPE]: JSON.stringify(payload)
	};
}

/** Fill a `copy`/`cut` event's clipboard. The caller prevents the default. */
export function writeClipboard(data: DataTransfer, payload: ClipPayload): void {
	for (const [type, value] of Object.entries(clipFormats(payload))) data.setData(type, value);
}

/** Copy from a button rather than a copy event. Returns false when the browser refused. */
export function copyClipPayload(payload: ClipPayload): boolean {
	return copyFormats(clipFormats(payload));
}

/** Clopen's payload a paste carries, if any — also one from a Clopen before the shared format. */
export function readClipboard(data: DataTransfer | null | undefined): ClipPayload | null {
	if (!data) return null;
	try {
		return parseClipPayload(data.getData(CLIP_TYPE)) ?? parseLegacyNotePayload(data.getData(LEGACY_NOTE_CLIP_TYPE));
	} catch {
		return null;
	}
}

// ── Getting the bytes back ───────────────────────────────────

const EXTENSION_BY_TYPE: Record<string, string> = {
	'image/png': '.png',
	'image/jpeg': '.jpg',
	'image/gif': '.gif',
	'image/webp': '.webp'
};

async function fetchBlob(url: string): Promise<Blob | null> {
	try {
		const response = await fetch(url);
		return response.ok ? await response.blob() : null;
	} catch {
		return null;
	}
}

function base64ToBlob(base64: string, type: string): Blob | null {
	try {
		const binary = atob(base64);
		const bytes = new Uint8Array(binary.length);
		for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
		return new Blob([bytes], { type });
	} catch {
		return null;
	}
}

async function readItemBytes(item: ClipItem): Promise<Blob | null> {
	if (item.src) {
		const blob = await fetchBlob(item.src);
		if (blob) return blob;
	}
	if (item.data !== undefined) {
		const blob = base64ToBlob(item.data, item.mediaType);
		if (blob) return blob;
	}
	if (item.blob) {
		try {
			return await fetchStoredAttachment(item.blob, item.mediaType);
		} catch (error) {
			debug.warn('chat', `Stored file ${item.name} could not be read:`, error);
		}
	}
	if (item.imageId) {
		const url = await resolveNoteImageUrl(item.imageId);
		const blob = url ? await fetchBlob(url) : null;
		if (blob) return blob;
	}
	if (item.path) {
		try {
			const response = await ws.http('files:read-content', { path: item.path });
			if (response.content) return base64ToBlob(response.content, item.mediaType);
		} catch (error) {
			debug.warn('chat', `Saved file ${item.path} could not be read:`, error);
		}
	}
	if (item.context?.path && isReferenceKind(item.context.kind)) {
		const document = referenceDocument({ ...item.context, path: item.context.path });
		return new Blob([document.text], { type: 'text/markdown' });
	}
	return null;
}

/**
 * The bytes of a file in a payload, as a file named `name`.
 *
 * The preview URL first — it is the only copy of a file still uploading, and
 * it is instant — then whatever stored copy there is, which is what a paste
 * in another tab, or after the preview was released, has to fall back to.
 */
export async function loadClipItem(item: ClipItem, name: string): Promise<File | null> {
	const blob = await readItemBytes(item);
	if (!blob) {
		debug.warn('chat', `Could not read pasted file ${name}`);
		return null;
	}
	const type = blob.type || effectiveMimeType(name, item.mediaType);
	const extension = EXTENSION_BY_TYPE[type];
	const fileName = extension && !/\.[a-z0-9]+$/i.test(name) ? `${name}${extension}` : name;
	return new File([blob], fileName, { type });
}

// ── A selection in the conversation ──────────────────────────

/** Set on every `@N` chip and file card of a sent message: `<owner>:<N>`. */
export const CLIP_KEY_ATTRIBUTE = 'data-clip-key';

/** Each message on screen, by owner id: its file under a number. */
const owners = new Map<string, (index: number) => ClipSource | null>();

let ownerCount = 0;

/** A fresh owner id for a message on screen. */
export function newClipOwner(): string {
	return `m${++ownerCount}`;
}

export function clipKey(owner: string, index: number): string {
	return `${owner}:${index}`;
}

const MARK_OPEN = '\uE000';
const MARK_CLOSE = '\uE001';
const MARK_RE = /\uE000(\d+)\uE001/g;

/** Whether the copy belongs to a text field or an editor — they write their own. */
function isEditableTarget(node: Element | null): boolean {
	if (!node) return false;
	if (node instanceof HTMLTextAreaElement || node instanceof HTMLInputElement) return true;
	return node instanceof HTMLElement && node.isContentEditable;
}

/**
 * The payload for a selection across sent messages, or null when it holds
 * no file — then the browser copies as it always did.
 *
 * A file goes when its `@N` or its card is in the selection. The text is the
 * selection as the browser reads it, with each file's placeholder where it
 * was.
 */
export function selectionClip(range: Range): ClipPayload | null {
	const fragment = range.cloneContents();
	const keyed = Array.from(fragment.querySelectorAll<HTMLElement>(`[${CLIP_KEY_ATTRIBUTE}]`));
	if (keyed.length === 0) return null;

	const items: ClipItem[] = [];
	const refByKey = new Map<string, string>();
	for (const element of keyed) {
		// Inside one replaced already.
		if (!fragment.contains(element)) continue;
		const key = element.getAttribute(CLIP_KEY_ATTRIBUTE) ?? '';
		const split = key.lastIndexOf(':');
		const source = split > 0 ? owners.get(key.slice(0, split))?.(Number(key.slice(split + 1))) ?? null : null;
		let text: string;
		if (isReachable(source)) {
			let ref = refByKey.get(key);
			if (!ref) {
				ref = String(items.length + 1);
				refByKey.set(key, ref);
				items.push({ ...source, ref });
			}
			text = ` ${MARK_OPEN}${ref}${MARK_CLOSE} `;
		} else {
			text = source ? ` ${itemLabel(source)} ` : (element.textContent ?? '');
		}
		element.replaceWith(document.createTextNode(text));
	}
	if (items.length === 0) return null;

	// Read the way the browser reads a selection — paragraphs, lists, tables —
	// which needs the nodes laid out: off screen, not hidden.
	const host = document.createElement('div');
	host.setAttribute('aria-hidden', 'true');
	host.style.cssText = 'position:fixed;left:-100000px;top:0;width:800px;opacity:0;pointer-events:none;white-space:normal;';
	host.appendChild(fragment);
	document.body.appendChild(host);
	let text: string;
	try {
		text = host.innerText;
	} finally {
		host.remove();
	}

	const byRef = new Map(items.map((item) => [item.ref, item]));
	// Only the space around a file's marker is tidied: a code block's own
	// indentation and spacing stay as the browser read them.
	const markdown = text
		.replace(/[ \t]*(\uE000\d+\uE001)[ \t]*/g, ' $1 ')
		.replace(/(^|\n) (?=\uE000)/g, '$1')
		.replace(/(\uE001) (?=\n|$)/g, '$1')
		.replace(MARK_RE, (_match, ref: string) => {
			const item = byRef.get(ref);
			return item ? itemPlaceholder(ref, item.name, isImageItem(item)) : '';
		})
		.trim();
	return { version: 2, origin: 'chat', title: null, markdown, html: clipNoteHtml(markdown, items), items };
}

function handleDocumentCopy(event: ClipboardEvent): void {
	if (event.defaultPrevented || !event.clipboardData) return;
	if (isEditableTarget(document.activeElement)) return;
	const selection = window.getSelection();
	if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return;
	const payload = selectionClip(selection.getRangeAt(0));
	if (!payload) return;
	event.preventDefault();
	writeClipboard(event.clipboardData, payload);
}

/**
 * A message on screen names its files for copies of a selection. Returns the
 * release. The copy listener lives only while some message is registered.
 */
export function registerClipOwner(id: string, lookup: (index: number) => ClipSource | null): () => void {
	if (owners.size === 0) document.addEventListener('copy', handleDocumentCopy);
	owners.set(id, lookup);
	return () => {
		if (owners.get(id) !== lookup) return;
		owners.delete(id);
		if (owners.size === 0) document.removeEventListener('copy', handleDocumentCopy);
	};
}
