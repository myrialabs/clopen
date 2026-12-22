/**
 * Clopen content on the clipboard — text together with its files.
 *
 * A browser copy carries text and an HTML fragment and nothing else. Copied
 * out of a note, every image pointed at a `blob:` URL only the copying page
 * could read; copied out of the chat box or a sent message, the text said
 * "@1" and the file it named stayed behind. Wherever it was pasted the files
 * were gone, or worse, `@1` named another file.
 *
 * So a copy from Notes, the chat box, a sent message or a queued one also
 * writes a payload of its own (`CLIP_TYPE`) that names each file by where its
 * bytes are — a stored attachment, a note image, a file saved for the session,
 * bytes held inline, or a preview only the copying page can read. A paste
 * that understands it takes them back: the chat box attaches them with fresh
 * `@N` where they were, Notes puts the images back into the note. Apps
 * outside Clopen get readable text and HTML with the pictures it could embed.
 *
 * The text travels as markdown with a placeholder per file, which is what the
 * engines read and what a long note is saved as when it becomes a file.
 *
 * This module is the pure half — format, parsing and composition. Reading the
 * DOM and fetching bytes live in `rich-clipboard-dom.ts`.
 */

import { mentionSpans } from '$shared/utils/attachment-mentions';
import { CONTEXT_NOUNS } from '$shared/utils/context-document';
import type { ContextSource } from '$shared/types/mentions';

/** Custom clipboard type; same-origin pastes read it back with `getData`. */
export const CLIP_TYPE = 'application/x-clopen-clip';

/** What a Clopen from before the shared format wrote for a copy from Notes. */
export const LEGACY_NOTE_CLIP_TYPE = 'application/x-clopen-note';

/** Text of a note longer than this is attached as a markdown file instead of pasted. */
export const LONG_NOTE_TEXT_CHARS = 2000;

const FOLDER_MEDIA_TYPE = 'inode/directory';

/**
 * One file on the clipboard. Any of the sources may be set; a paste takes the
 * first it can use.
 */
export interface ClipItem {
	/** The placeholder's key in `markdown` and `data-clip-ref` in `html`. */
	ref: string;
	/** File name it was attached under. */
	name: string;
	mediaType: string;
	size?: number;
	/** A stored chat attachment. */
	blob?: string;
	/** A stored note image. */
	imageId?: string | null;
	/** base64 bytes, for a file the copy held inline. */
	data?: string;
	/** A file saved in the session's folder, read back from the server. */
	path?: string;
	/** Object URL it was shown from — readable only by the page that copied. */
	src?: string | null;
	/** What an `@` mention attached. A project file, skill or subagent is mentioned again by path. */
	context?: ContextSource;
}

export interface ClipPayload {
	version: 2;
	/** A note's long text becomes a file when pasted into the chat; a chat's never does. */
	origin: 'note' | 'chat';
	/** Set when a whole note was copied; names the markdown file. */
	title: string | null;
	markdown: string;
	/** HTML for a note: images as `<img data-clip-ref>` with no `src`, other files as their names. */
	html: string;
	items: ClipItem[];
}

const PLACEHOLDER_PREFIX = 'clopen-clip:';
// `clopen-note-image:` is what payloads from before the shared format used.
const PLACEHOLDER_RE = /(!?)\[([^\]]*)\]\(clopen-(?:clip|note-image):([^)\s]+)\)/g;

export function isImageItem(item: Pick<ClipItem, 'mediaType'>): boolean {
	return item.mediaType.startsWith('image/');
}

/** The markdown that stands for a file until a paste decides what it becomes. */
export function itemPlaceholder(ref: string, name: string, image = true): string {
	return `${image ? '!' : ''}[${name.replace(/[[\]]/g, '')}](${PLACEHOLDER_PREFIX}${ref})`;
}

/** An image's placeholder. */
export function imagePlaceholder(ref: string, name: string): string {
	return itemPlaceholder(ref, name, true);
}

/** How a file reads where it cannot be attached: "[image: chart.png]", "[note: Plan]". */
export function itemLabel(item: Pick<ClipItem, 'name' | 'mediaType' | 'context'> | undefined, alt = ''): string {
	if (!item) return `[file: ${alt || 'file'}]`;
	if (item.context) return `[${CONTEXT_NOUNS[item.context.kind] ?? 'file'}: ${item.context.label || item.name}]`;
	if (item.mediaType === FOLDER_MEDIA_TYPE) return `[folder: ${item.name}]`;
	return `[${isImageItem(item) ? 'image' : 'file'}: ${item.name || alt || 'file'}]`;
}

function isString(value: unknown): value is string {
	return typeof value === 'string';
}

function parseItem(raw: unknown): ClipItem | null {
	if (!raw || typeof raw !== 'object') return null;
	const value = raw as Record<string, unknown>;
	if (!isString(value.ref) || !isString(value.name) || !isString(value.mediaType)) return null;
	const context = value.context && typeof value.context === 'object' ? (value.context as ContextSource) : undefined;
	return {
		ref: value.ref,
		name: value.name,
		mediaType: value.mediaType,
		...(typeof value.size === 'number' && { size: value.size }),
		...(isString(value.blob) && { blob: value.blob }),
		...(isString(value.imageId) && { imageId: value.imageId }),
		...(isString(value.data) && { data: value.data }),
		...(isString(value.path) && { path: value.path }),
		...(isString(value.src) && { src: value.src }),
		...(context && isString(context.kind) && isString(context.label) && { context })
	};
}

/** The payload a paste carries, or null when it is not Clopen's or is malformed. */
export function parseClipPayload(raw: string | null | undefined): ClipPayload | null {
	if (!raw) return null;
	try {
		const value = JSON.parse(raw) as Record<string, unknown>;
		if (value?.version !== 2 || !isString(value.markdown) || !Array.isArray(value.items)) return null;
		return {
			version: 2,
			origin: value.origin === 'chat' ? 'chat' : 'note',
			title: isString(value.title) ? value.title : null,
			markdown: value.markdown,
			html: isString(value.html) ? value.html : '',
			items: value.items.map(parseItem).filter((item): item is ClipItem => item !== null)
		};
	} catch {
		return null;
	}
}

/** A copy from Notes made by a Clopen from before the shared format, read as one. */
export function parseLegacyNotePayload(raw: string | null | undefined): ClipPayload | null {
	if (!raw) return null;
	try {
		const value = JSON.parse(raw) as Record<string, unknown>;
		if (value?.version !== 1 || !isString(value.markdown) || !Array.isArray(value.images)) return null;
		const items = value.images.flatMap((raw): ClipItem[] => {
			const image = raw as Record<string, unknown> | null;
			if (!image || !isString(image.ref) || !isString(image.name)) return [];
			return [{
				ref: image.ref,
				name: image.name,
				mediaType: 'image/png',
				...(isString(image.imageId) && { imageId: image.imageId }),
				...(isString(image.src) && { src: image.src })
			}];
		});
		return {
			version: 2,
			origin: 'note',
			title: isString(value.title) ? value.title : null,
			markdown: value.markdown,
			html: isString(value.html) ? value.html : '',
			items
		};
	} catch {
		return null;
	}
}

/** Markdown with every placeholder swapped for what `replace` returns. */
function replacePlaceholders(markdown: string, replace: (ref: string, alt: string, image: boolean) => string): string {
	return markdown.replace(PLACEHOLDER_RE, (_match, bang: string, alt: string, ref: string) => replace(ref, alt, bang === '!'));
}

function itemsByRef(payload: Pick<ClipPayload, 'items'>): Map<string, ClipItem> {
	return new Map(payload.items.map((item) => [item.ref, item]));
}

/** Plain text for apps that only take text: files become a readable mention. */
export function clipPlainText(payload: Pick<ClipPayload, 'markdown' | 'items'>): string {
	const items = itemsByRef(payload);
	return replacePlaceholders(payload.markdown, (ref, alt) => itemLabel(items.get(ref), alt));
}

/** The text a reader sees, without the files — what "long" is measured on. */
export function clipTextLength(markdown: string): number {
	return replacePlaceholders(markdown, () => '').trim().length;
}

export function isLongNoteText(markdown: string): boolean {
	return clipTextLength(markdown) > LONG_NOTE_TEXT_CHARS;
}

/** What makes two items one file, so it is attached and named once. */
export function itemIdentity(item: ClipItem): string {
	if (item.blob) return `blob:${item.blob}`;
	if (item.imageId) return `note:${item.imageId}`;
	if (item.context?.path) return `ref:${item.context.kind}:${item.context.path}`;
	if (item.path) return `path:${item.path}`;
	if (item.src) return `src:${item.src}`;
	return `ref:${item.ref}`;
}

/**
 * A distinct file name per file.
 *
 * Two pasted screenshots are both "image.png" more often than not, and the
 * chat box treats a second file with the same name and size as the first one
 * attached again. Different files get " (2)", " (3)"…; the same file copied
 * twice keeps one name, because it is one file.
 */
export function uniqueItemNames(items: ClipItem[]): Map<string, string> {
	const names = new Map<string, string>();
	const byIdentity = new Map<string, string>();
	const used = new Set<string>();
	for (const item of items) {
		const identity = itemIdentity(item);
		const known = byIdentity.get(identity);
		if (known) {
			names.set(item.ref, known);
			continue;
		}
		const base = item.name.trim() || (isImageItem(item) ? 'image.png' : 'file');
		const dot = base.lastIndexOf('.');
		const stem = dot > 0 ? base.slice(0, dot) : base;
		const extension = dot > 0 ? base.slice(dot) : '';
		let name = base;
		for (let n = 2; used.has(name.toLowerCase()); n++) name = `${stem} (${n})${extension}`;
		used.add(name.toLowerCase());
		byIdentity.set(identity, name);
		names.set(item.ref, name);
	}
	return names;
}

/** File name for a note saved as markdown. */
export function markdownFileName(title: string | null): string {
	const printable = Array.from(title ?? '')
		.filter((char) => char.charCodeAt(0) >= 32)
		.join('');
	const stem = printable
		.trim()
		.replace(/[\\/:*?"<>|]+/g, ' ')
		.replace(/\s+/g, ' ')
		.trim()
		.slice(0, 80);
	return `${stem || 'note'}.md`;
}

/**
 * The markdown file a long paste becomes. Files point at the attachments by
 * file name — stable however the `@N` numbers move afterwards.
 */
export function markdownFileContent(
	payload: Pick<ClipPayload, 'markdown' | 'title' | 'items'>,
	names: Map<string, string>
): string {
	const items = itemsByRef(payload);
	const body = replacePlaceholders(payload.markdown, (ref, alt, image) => {
		const name = names.get(ref);
		if (!name) return itemLabel(items.get(ref), alt);
		return `${image ? '!' : ''}[${alt || name}](${encodeURI(name)})`;
	});
	const heading = payload.title?.trim() ? `# ${payload.title.trim()}\n\n` : '';
	return `${heading}${body.trim()}\n`;
}

/**
 * The text a paste puts in the chat box: the words with each file's `@N`
 * exactly where the file was. A file that could not be attached is named
 * instead, so the sentence around it still reads.
 */
export function inlineClipText(payload: Pick<ClipPayload, 'markdown' | 'items'>, tokenFor: (ref: string) => string | null): string {
	const items = itemsByRef(payload);
	const { markdown } = payload;
	let result = '';
	let last = 0;
	for (const match of markdown.matchAll(PLACEHOLDER_RE)) {
		const [whole, , alt, ref] = match;
		const start = match.index ?? 0;
		result += markdown.slice(last, start);
		const token = tokenFor(ref) ?? itemLabel(items.get(ref), alt);
		const next = markdown.slice(start + whole.length, start + whole.length + 1);
		const lead = result && !/\s$/.test(result) ? ' ' : '';
		const trail = next && !/^\s/.test(next) ? ' ' : '';
		result += `${lead}${token}${trail}`;
		last = start + whole.length;
	}
	result += markdown.slice(last);
	return result.trim();
}

function escapeHtml(text: string): string {
	return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/**
 * HTML a note can take for chat text: each image where it was in its line,
 * every other file by its name — a note only keeps pictures. Lines are
 * joined by breaks, so the first one carries on the line the caret is in.
 */
export function clipNoteHtml(markdown: string, items: ClipItem[]): string {
	const byRef = new Map(items.map((item) => [item.ref, item]));
	return markdown
		.split('\n')
		.map((line) => {
			let html = '';
			let last = 0;
			for (const match of line.matchAll(PLACEHOLDER_RE)) {
				const [whole, , alt, ref] = match;
				const start = match.index ?? 0;
				html += escapeHtml(line.slice(last, start));
				const item = byRef.get(ref);
				html += item && isImageItem(item)
					? `<img data-clip-ref="${escapeHtml(ref)}" alt="${escapeHtml(item.name)}">`
					: escapeHtml(itemLabel(item, alt));
				last = start + whole.length;
			}
			html += escapeHtml(line.slice(last));
			return html;
		})
		.join('<br>');
}

/** A file in the chat box or in a message, as the clipboard names it. */
export type ClipSource = Omit<ClipItem, 'ref'>;

/** Whether a paste could find the file's bytes; one that could not is only named. */
export function isReachable(source: ClipSource | null | undefined): source is ClipSource {
	return !!source && !!(source.blob || source.imageId || source.data !== undefined || source.path || source.src || source.context?.path);
}

function chatPayload(markdown: string, items: ClipItem[]): ClipPayload {
	return { version: 2, origin: 'chat', title: null, markdown, html: clipNoteHtml(markdown, items), items };
}

/**
 * The payload for `start`…`end` of a chat text whose `@N` name `sources`
 * (`sources[0]` is `@1`), or null when no file is in it — then a copy is
 * left to the browser.
 *
 * A token goes only when the whole of it is selected. Selecting the whole
 * text takes every file, also one whose `@N` was deleted from the words.
 */
export function chatTextClip(text: string, start: number, end: number, sources: Array<ClipSource | null>): ClipPayload | null {
	const from = Math.max(0, Math.min(start, end));
	const to = Math.min(text.length, Math.max(start, end));
	if (from === to) return null;

	const items: ClipItem[] = [];
	const refByIndex = new Map<number, string>();
	const refFor = (index: number): string | null => {
		const source = sources[index - 1];
		if (!isReachable(source)) return null;
		let ref = refByIndex.get(index);
		if (!ref) {
			ref = String(items.length + 1);
			refByIndex.set(index, ref);
			items.push({ ...source, ref });
		}
		return ref;
	};

	let markdown = '';
	let last = from;
	for (const span of mentionSpans(text, sources.length)) {
		if (span.start < from || span.end > to) continue;
		const source = sources[span.index - 1];
		const ref = refFor(span.index);
		markdown += text.slice(last, span.start);
		markdown += ref && source ? itemPlaceholder(ref, source.name, isImageItem(source)) : itemLabel(source ?? undefined);
		last = span.end;
	}
	markdown += text.slice(last, to);

	const whole = text.slice(0, from).trim() === '' && text.slice(to).trim() === '';
	if (whole) {
		const rest: string[] = [];
		sources.forEach((source, i) => {
			if (!isReachable(source) || refByIndex.has(i + 1)) return;
			const ref = refFor(i + 1);
			if (ref) rest.push(itemPlaceholder(ref, source.name, isImageItem(source)));
		});
		if (rest.length > 0) markdown = markdown.trim() ? `${markdown.trimEnd()} ${rest.join(' ')}` : rest.join(' ');
	}

	if (items.length === 0) return null;
	return chatPayload(markdown, items);
}

/** The payload for a whole chat text and its files, or null when it has none. */
export function chatMessageClip(text: string, sources: Array<ClipSource | null>): ClipPayload | null {
	if (!sources.some(isReachable)) return null;
	if (!text) {
		const items = sources.flatMap((source, i): ClipItem[] => (isReachable(source) ? [{ ...source, ref: String(i + 1) }] : []));
		return chatPayload(items.map((item) => itemPlaceholder(item.ref, item.name, isImageItem(item))).join(' '), items);
	}
	return chatTextClip(text, 0, text.length, sources);
}

/** A message's content block, as loosely as the clipboard needs it. */
interface MessageBlock {
	type: string;
	text?: string;
	index?: number;
	title?: string;
	mediaType?: string;
	data?: string;
	blob?: string;
	path?: string;
	size?: number;
	source?: ContextSource;
}

/**
 * A sent user message's text and files — each under the number its `@N`
 * uses, the way the message shows them. The server's note about a file it
 * could not keep is not something the user wrote, and stays out.
 */
export function messageClipParts(content: readonly MessageBlock[]): { text: string; sources: Array<ClipSource | null> } {
	const texts: string[] = [];
	const sources: Array<ClipSource | null> = [];
	let position = 0;
	for (const block of content) {
		if (block.type === 'text') {
			if (typeof block.text === 'string' && !/^\[Attachment @\d+ .*\]$/s.test(block.text)) texts.push(block.text);
			continue;
		}
		if (block.type !== 'image' && block.type !== 'document' && block.type !== 'file') continue;
		position++;
		const number = block.index ?? position;
		const mediaType = block.mediaType || (block.type === 'image' ? 'image/png' : 'application/octet-stream');
		const name = block.title || `${block.type === 'image' ? 'image' : 'document'}-${number}.${mediaType.split('/')[1] || 'bin'}`;
		const source: ClipSource = {
			name,
			mediaType,
			...(typeof block.size === 'number' && { size: block.size }),
			...(block.blob && { blob: block.blob }),
			...(block.data && { data: block.data }),
			...(block.type === 'file' && block.path && { path: block.path }),
			...(block.source && { context: block.source })
		};
		sources[number - 1] = source;
	}
	for (let i = 0; i < sources.length; i++) if (sources[i] === undefined) sources[i] = null;
	return { text: texts.join('\n\n'), sources };
}
