import { describe, expect, it } from 'bun:test';
import { checklistProgress, noteHtmlToMarkdown, noteHtmlToText, noteImageIds } from './note-content';

describe('noteHtmlToMarkdown', () => {
	it('keeps the lines, marks and links of a note', () => {
		const html = '<h2>Plan</h2>first line<div>second <b>bold </b>&amp; <i>it</i></div><div><a href="https://a.test/?x=1&amp;y=2">site</a></div>';
		expect(noteHtmlToMarkdown(html)).toBe('## Plan\n\nfirst line\nsecond **bold** & *it*\n\n[site](https://a.test/?x=1&y=2)');
	});

	it('writes lists, nested ones and checklists', () => {
		expect(noteHtmlToMarkdown('<ol><li>one</li><li>two<ul><li>deep</li></ul></li></ol>')).toBe('1. one\n2. two\n  - deep');
		expect(noteHtmlToMarkdown('<ul data-checklist=""><li data-checked="true">a</li><li data-checked="false">b</li></ul>')).toBe('- [x] a\n- [ ] b');
	});

	it('leaves a code block exactly as it was typed', () => {
		expect(noteHtmlToMarkdown('<pre><code>if (a &lt; b) {\n\n\n  go();  \n}</code></pre>')).toBe('```\nif (a < b) {\n\n\n  go();  \n}\n```');
	});

	it('says where a picture was', () => {
		const html = 'see <img data-image-id="i1" src="/x"> and <img src="/y">';
		expect(noteHtmlToMarkdown(html, (id) => (id ? `[image: ${id}]` : ''))).toBe('see [image: i1] and');
		expect(noteImageIds(html)).toEqual(['i1']);
	});

	it('decodes an escaped entity once', () => {
		expect(noteHtmlToMarkdown('&amp;lt;b&amp;gt;')).toBe('&lt;b&gt;');
	});
});

describe('list row helpers', () => {
	it('separates lines and drops tags', () => {
		expect(noteHtmlToText('one<div>two&nbsp;three</div><img alt="a > b">')).toBe('one two three');
	});

	it('counts checklist items, not text that looks like one', () => {
		expect(checklistProgress('<ul data-checklist=""><li data-checked="true">x</li><li data-checked="false">data-checked="true"</li></ul>')).toEqual({ done: 1, total: 2 });
		expect(checklistProgress('<ul><li>plain</li></ul>')).toBeNull();
	});
});
