/**
 * Notes content on the clipboard — the half that touches the DOM.
 *
 * Builds the payload from the editor's own nodes, writes it, and turns an
 * image in a payload back into a file. The format itself is described in
 * `note-clipboard.ts`.
 */

import { resolveNoteImageUrl } from '$frontend/stores/features/notes.svelte';
import { copyFormats } from '$frontend/utils/clipboard';
import { effectiveMimeType } from '$frontend/utils/file-type';
import { debug } from '$shared/utils/logger';
import {
	imagePlaceholder,
	notePlainText,
	NOTE_CLIPBOARD_TYPE,
	parseNotePayload,
	type NoteClipboardImage,
	type NoteClipboardPayload
} from './note-clipboard';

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

function renderChildren(node: Node, ctx: MarkdownContext): string {
	let out = '';
	for (const child of Array.from(node.childNodes)) out += renderNode(child, ctx);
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
		lines.push(`${indent}${ordered ? `${number++}. ` : '- '}${content}`);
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
		// The editor makes a <div> per line, not per paragraph.
		case 'div':
			return `\n${inner()}\n`;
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
			return ref ? `\n${imagePlaceholder(ref, element.getAttribute('alt') ?? '')}\n` : '';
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
export function buildNotePayload(source: DocumentFragment | HTMLElement, title: string | null = null): NoteClipboardPayload {
	const host = document.createElement('div');
	if (source instanceof DocumentFragment) host.appendChild(source.cloneNode(true));
	else host.innerHTML = source.innerHTML;

	const images: NoteClipboardImage[] = [];
	for (const node of Array.from(host.querySelectorAll('img'))) {
		const img = node as HTMLImageElement;
		const imageId = img.getAttribute('data-image-id');
		const rawSrc = img.getAttribute('src');
		const src = rawSrc?.startsWith('blob:') ? rawSrc : null;
		if (!imageId && !src) {
			img.remove();
			continue;
		}
		const ref = String(images.length + 1);
		images.push({ ref, imageId, name: img.getAttribute('alt') || `image-${ref}.png`, src });
		img.setAttribute('data-clip-ref', ref);
		img.removeAttribute('src');
		img.removeAttribute('data-pending-id');
		img.removeAttribute('title');
		img.classList.remove('ring-2', 'ring-violet-500');
		if (!img.getAttribute('class')) img.removeAttribute('class');
	}

	return { version: 1, title, markdown: htmlToMarkdown(host), html: host.innerHTML, images };
}

/** Every format a copy from Notes carries, keyed by clipboard type. */
export function noteClipboardFormats(payload: NoteClipboardPayload): Record<string, string> {
	const text = notePlainText(payload);
	return {
		'text/plain': payload.title?.trim() ? `# ${payload.title.trim()}\n\n${text}` : text,
		'text/html': payload.html,
		[NOTE_CLIPBOARD_TYPE]: JSON.stringify(payload)
	};
}

/** Fill a `copy`/`cut` event's clipboard. The caller prevents the default. */
export function writeNoteClipboard(data: DataTransfer, payload: NoteClipboardPayload): void {
	for (const [type, value] of Object.entries(noteClipboardFormats(payload))) data.setData(type, value);
}

/** Copy from a button rather than a copy event. Returns false when the browser refused. */
export function copyNotePayload(payload: NoteClipboardPayload): boolean {
	return copyFormats(noteClipboardFormats(payload));
}

/** The Notes payload a paste carries, if any. */
export function readNoteClipboard(data: DataTransfer | null | undefined): NoteClipboardPayload | null {
	if (!data) return null;
	try {
		return parseNotePayload(data.getData(NOTE_CLIPBOARD_TYPE));
	} catch {
		return null;
	}
}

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

/**
 * The bytes of an image in a payload, as a file named `name`.
 *
 * The preview URL first — it is the only copy of an image still uploading,
 * and it is instant — then the stored attachment, which is what a paste in
 * another tab, or after the preview was released, has to fall back to.
 */
export async function loadNoteClipboardImage(image: NoteClipboardImage, name: string): Promise<File | null> {
	let blob = image.src ? await fetchBlob(image.src) : null;
	if (!blob && image.imageId) {
		const url = await resolveNoteImageUrl(image.imageId);
		if (url) blob = await fetchBlob(url);
	}
	if (!blob) {
		debug.warn('notes', `Could not read pasted image ${name}`);
		return null;
	}
	const type = blob.type || effectiveMimeType(name, '');
	const extension = EXTENSION_BY_TYPE[type];
	const fileName = extension && !/\.[a-z0-9]+$/i.test(name) ? `${name}${extension}` : name;
	return new File([blob], fileName, { type });
}
