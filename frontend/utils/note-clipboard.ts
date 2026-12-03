/**
 * Notes content on the clipboard.
 *
 * Copying out of a note used to put its text and an HTML fragment on the
 * clipboard and nothing else. Every image in that HTML pointed at a `blob:`
 * URL of the copying page, so wherever it was pasted the pictures were gone:
 * the chat box took the text and silently dropped the rest.
 *
 * So a copy from Notes also writes a payload of its own (`NOTE_CLIPBOARD_TYPE`)
 * that names each image by what it is — the stored attachment id, or for one
 * still uploading, the preview it is shown from. A paste that understands it
 * fetches the bytes back: the chat box turns them into attachments with their
 * `@N` where the images were, Notes re-uploads them into the note it lands in.
 *
 * The text travels as markdown with a placeholder per image, which is what the
 * engines read and what a long note is saved as when it becomes a file.
 *
 * This module is the pure half — format, parsing and composition. Reading the
 * editor's DOM and fetching bytes live in `note-clipboard-dom.ts`.
 */

/** Custom clipboard type; same-origin pastes read it back with `getData`. */
export const NOTE_CLIPBOARD_TYPE = 'application/x-clopen-note';

/** Text longer than this is attached as a markdown file instead of pasted. */
export const LONG_NOTE_TEXT_CHARS = 2000;

export interface NoteClipboardImage {
	/** The placeholder's key in `markdown` and `data-clip-ref` in `html`. */
	ref: string;
	/** Stored attachment id; null for an image still uploading. */
	imageId: string | null;
	/** File name the image was added under (its `alt`). */
	name: string;
	/** Object URL it was shown from — readable only by the page that copied. */
	src: string | null;
}

export interface NoteClipboardPayload {
	version: 1;
	/** Set when a whole note was copied; names the markdown file. */
	title: string | null;
	markdown: string;
	/** The note's own HTML, images marked with `data-clip-ref` and no `src`. */
	html: string;
	images: NoteClipboardImage[];
}

const PLACEHOLDER_PREFIX = 'clopen-note-image:';
const PLACEHOLDER_RE = /!\[([^\]]*)\]\(clopen-note-image:([^)\s]+)\)/g;

/** The markdown that stands for an image until a paste decides what it becomes. */
export function imagePlaceholder(ref: string, name: string): string {
	return `![${name.replace(/[[\]]/g, '')}](${PLACEHOLDER_PREFIX}${ref})`;
}

/** The payload a paste carries, or null when it is not from Notes or is malformed. */
export function parseNotePayload(raw: string | null | undefined): NoteClipboardPayload | null {
	if (!raw) return null;
	try {
		const value = JSON.parse(raw) as Partial<NoteClipboardPayload>;
		if (value?.version !== 1 || typeof value.markdown !== 'string' || !Array.isArray(value.images)) return null;
		return {
			version: 1,
			title: typeof value.title === 'string' ? value.title : null,
			markdown: value.markdown,
			html: typeof value.html === 'string' ? value.html : '',
			images: value.images.filter(
				(image): image is NoteClipboardImage =>
					!!image && typeof image.ref === 'string' && typeof image.name === 'string'
			)
		};
	} catch {
		return null;
	}
}

/** Markdown with every placeholder swapped for what `replace` returns. */
function replacePlaceholders(markdown: string, replace: (ref: string, alt: string) => string): string {
	return markdown.replace(PLACEHOLDER_RE, (_match, alt: string, ref: string) => replace(ref, alt));
}

/** Plain text for apps that only take text: images become a readable mention. */
export function notePlainText(payload: Pick<NoteClipboardPayload, 'markdown'>): string {
	return replacePlaceholders(payload.markdown, (_ref, alt) => `[image: ${alt || 'image'}]`);
}

/** The text a reader sees, without the images — what "long" is measured on. */
export function noteTextLength(markdown: string): number {
	return replacePlaceholders(markdown, () => '').trim().length;
}

export function isLongNoteText(markdown: string): boolean {
	return noteTextLength(markdown) > LONG_NOTE_TEXT_CHARS;
}

/**
 * A distinct file name per image.
 *
 * Two pasted screenshots are both "image.png" more often than not, and the
 * chat box treats a second file with the same name and size as the first one
 * attached again. Different images get " (2)", " (3)"…; the same image copied
 * twice keeps one name, because it is one file.
 */
export function uniqueImageNames(images: NoteClipboardImage[]): Map<string, string> {
	const names = new Map<string, string>();
	const byIdentity = new Map<string, string>();
	const used = new Set<string>();
	for (const image of images) {
		const identity = image.imageId ?? image.src ?? image.ref;
		const known = byIdentity.get(identity);
		if (known) {
			names.set(image.ref, known);
			continue;
		}
		const base = image.name.trim() || 'image.png';
		const dot = base.lastIndexOf('.');
		const stem = dot > 0 ? base.slice(0, dot) : base;
		const extension = dot > 0 ? base.slice(dot) : '';
		let name = base;
		for (let n = 2; used.has(name.toLowerCase()); n++) name = `${stem} (${n})${extension}`;
		used.add(name.toLowerCase());
		byIdentity.set(identity, name);
		names.set(image.ref, name);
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
 * The markdown file a long paste becomes. Images point at the attachments
 * by file name — stable however the `@N` numbers move afterwards.
 */
export function markdownFileContent(payload: Pick<NoteClipboardPayload, 'markdown' | 'title'>, names: Map<string, string>): string {
	const body = replacePlaceholders(payload.markdown, (ref, alt) => {
		const name = names.get(ref);
		return name ? `![${alt || name}](${encodeURI(name)})` : `[image: ${alt || 'image'}]`;
	});
	const heading = payload.title?.trim() ? `# ${payload.title.trim()}\n\n` : '';
	return `${heading}${body.trim()}\n`;
}

/**
 * The text a short paste puts in the box: the note's own words with each
 * image's `@N` exactly where the image was. An image that could not be
 * attached is named instead, so the sentence around it still reads.
 */
export function inlineNoteText(markdown: string, tokenFor: (ref: string) => string | null): string {
	let result = '';
	let last = 0;
	for (const match of markdown.matchAll(PLACEHOLDER_RE)) {
		const [whole, alt, ref] = match;
		const start = match.index ?? 0;
		result += markdown.slice(last, start);
		const token = tokenFor(ref) ?? `[image: ${alt || 'image'}]`;
		const next = markdown.slice(start + whole.length, start + whole.length + 1);
		const lead = result && !/\s$/.test(result) ? ' ' : '';
		const trail = next && !/^\s/.test(next) ? ' ' : '';
		result += `${lead}${token}${trail}`;
		last = start + whole.length;
	}
	result += markdown.slice(last);
	return result.trim();
}
