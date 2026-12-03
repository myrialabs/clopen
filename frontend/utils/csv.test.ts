import { describe, expect, test } from 'bun:test';
import { detectDelimiter, parseDelimited } from './csv';

describe('parseDelimited', () => {
	test('reads quoted fields with delimiters, quotes and line breaks', () => {
		const text = 'name,note\n"Ada, Countess","said ""hi""\nthen left"\nLinus,plain\n';
		expect(parseDelimited(text, ',')).toEqual([
			['name', 'note'],
			['Ada, Countess', 'said "hi"\nthen left'],
			['Linus', 'plain']
		]);
	});

	test('handles CRLF, a BOM and a last line without a break', () => {
		expect(parseDelimited('﻿a;b\r\n1;2', ';')).toEqual([['a', 'b'], ['1', '2']]);
	});
});

describe('detectDelimiter', () => {
	test('uses tab for .tsv and the most even split otherwise', () => {
		expect(detectDelimiter('a,b\n1,2', 'x.tsv')).toBe('\t');
		expect(detectDelimiter('a;b;c\n1;2;3\n4;5;6')).toBe(';');
		expect(detectDelimiter('a,b\n1,2')).toBe(',');
	});
});
