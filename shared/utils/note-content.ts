/**
 * Reading a note's stored HTML without a DOM.
 *
 * Notes are stored as the sanitized `innerHTML` of the editor, so the markup is
 * always well formed and only five entities occur. That is what lets a small
 * tokenizer do here: the server needs a note as markdown to hand it to a model,
 * and the lists need its text for every row without building an element each.
 */

const TOKEN = /<!--[\s\S]*?-->|<(\/?)([a-zA-Z][\w-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>|([^<]+|<)/g;

function decode(text: string): string {
	return text
		.replace(/&nbsp;|&#160;/g, ' ')
		.replace(/&lt;/g, '<')
		.replace(/&gt;/g, '>')
		.replace(/&quot;/g, '"')
		.replace(/&#39;|&apos;/g, "'")
		.replace(/&amp;/g, '&');
}

function attribute(attributes: string, name: string): string | null {
	const match = attributes.match(new RegExp(`(?:^|\\s)${name}=(?:"([^"]*)"|'([^']*)')`));
	return match ? decode(match[1] ?? match[2] ?? '') : null;
}

const BLOCKS = new Set(['p', 'div', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'li', 'ul', 'ol', 'pre', 'blockquote', 'br', 'hr', 'tr', 'table']);
const INLINE_MARKS: Record<string, string> = { b: '**', strong: '**', i: '*', em: '*', s: '~~', del: '~~', strike: '~~' };

/** A note as one line of text, for a list row and for searching. */
export function noteHtmlToText(html: string): string {
	let out = '';
	for (const [, , tag, , text] of html.matchAll(TOKEN)) {
		if (text !== undefined) out += decode(text);
		else if (tag && BLOCKS.has(tag.toLowerCase())) out += ' ';
	}
	return out.replace(/\s+/g, ' ').trim();
}

/** How much of a note's checklists is done; null when it has none. */
export function checklistProgress(html: string): { done: number; total: number } | null {
	let done = 0;
	let total = 0;
	for (const [, , tag, attributes] of html.matchAll(TOKEN)) {
		if (tag?.toLowerCase() !== 'li') continue;
		const checked = attribute(attributes ?? '', 'data-checked');
		if (checked === null) continue;
		total++;
		if (checked === 'true') done++;
	}
	return total > 0 ? { done, total } : null;
}

/** Ids of the images a note shows, in the order it shows them. */
export function noteImageIds(html: string): string[] {
	const ids: string[] = [];
	for (const [, , tag, attributes] of html.matchAll(TOKEN)) {
		const id = tag?.toLowerCase() === 'img' ? attribute(attributes ?? '', 'data-image-id') : null;
		if (id && !ids.includes(id)) ids.push(id);
	}
	return ids;
}

interface Frame {
	tag: string;
	attributes: string;
	out: string;
	/** Next number of an `<ol>`. */
	number: number;
}

/**
 * A note as markdown. `imageText` says what stands where a picture was; the
 * picture itself travels beside the text.
 */
export function noteHtmlToMarkdown(html: string, imageText: (imageId: string | null) => string = () => ''): string {
	const stack: Frame[] = [{ tag: '', attributes: '', out: '', number: 1 }];
	const top = () => stack[stack.length - 1];
	const inPre = () => stack.some((frame) => frame.tag === 'pre');

	const close = () => {
		const { tag, attributes, out } = stack.pop()!;
		const parent = top();
		const text = out.trim();
		const mark = INLINE_MARKS[tag];
		if (mark) {
			const [, before, body, after] = out.match(/^(\s*)([\s\S]*?)(\s*)$/)!;
			parent.out += body ? `${before}${mark}${body}${mark}${after}` : out;
		} else if (/^h[1-6]$/.test(tag)) {
			if (text) parent.out += `\n\n${'#'.repeat(Number(tag[1]))} ${text}\n\n`;
		} else if (tag === 'p') {
			parent.out += `\n\n${text}\n\n`;
		} else if (tag === 'div') {
			parent.out += `\n${out}\n`;
		} else if (tag === 'pre') {
			parent.out += `\n\n\`\`\`\n${out.replace(/\n$/, '')}\n\`\`\`\n\n`;
		} else if (tag === 'code') {
			parent.out += out && !inPre() ? `\`${out}\`` : out;
		} else if (tag === 'a') {
			const href = attribute(attributes, 'href');
			parent.out += href && href !== text ? `[${text || href}](${href})` : text;
		} else if (tag === 'blockquote') {
			parent.out += `\n\n${text.split('\n').map((line) => `> ${line}`).join('\n')}\n\n`;
		} else if (tag === 'li') {
			const checked = attribute(attributes, 'data-checked');
			const box = checked === null ? '' : checked === 'true' ? '[x] ' : '[ ] ';
			const bullet = parent.tag === 'ol' ? `${parent.number++}. ` : '- ';
			// A nested list comes out of its item already on lines of its own.
			parent.out += `${bullet}${box}${text.replace(/\n{2,}/g, '\n').replace(/\n/g, '\n  ')}\n`;
		} else if (tag === 'ul' || tag === 'ol') {
			parent.out += parent.tag === 'li' ? `\n${out.trimEnd()}\n` : `\n\n${out.trimEnd()}\n\n`;
		} else {
			parent.out += out;
		}
	};

	for (const [, slash, name, attributes = '', text] of html.matchAll(TOKEN)) {
		if (text !== undefined) {
			const decoded = decode(text);
			const frame = top();
			// Whitespace between items is layout of the markup, not content.
			if (frame.tag === 'ul' || frame.tag === 'ol') continue;
			frame.out += inPre() ? decoded : decoded.replace(/\s+/g, ' ');
			continue;
		}
		if (!name) continue;
		const tag = name.toLowerCase();
		if (tag === 'br') top().out += '\n';
		else if (tag === 'hr') top().out += '\n\n---\n\n';
		else if (tag === 'img') top().out += imageText(attribute(attributes, 'data-image-id'));
		else if (!slash) stack.push({ tag, attributes, out: '', number: 1 });
		else if (stack.some((frame) => frame.tag === tag)) {
			while (top().tag !== tag) close();
			close();
		}
	}
	while (stack.length > 1) close();

	// Collapse blank lines and trailing spaces, but never inside a code block.
	return stack[0].out
		.split(/(```[\s\S]*?```)/)
		.map((part, index) => (index % 2 ? part : part.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n')))
		.join('')
		.trim();
}
