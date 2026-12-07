/**
 * The similarity score behind rename pairing. It decides whether a moved file
 * is one change or two, so its edges — line endings, size gaps, empty files,
 * the threshold itself — are pinned here rather than left to the turn tests.
 */

import { describe, it, expect } from 'bun:test';

import { RENAME_THRESHOLD, detectRenames, fingerprint, fingerprintsFromBlobs, similarity } from './rename-detection';

const print = (text: string) => fingerprint(Buffer.from(text, 'utf8'));

describe('similarity', () => {
	it('scores identical content as a full match', () => {
		expect(similarity(print('a\nb\nc\n'), print('a\nb\nc\n'))).toBe(1);
	});

	it('ignores CRLF line endings, as git does for text', () => {
		const lf = print('one\ntwo\nthree\n');
		const crlf = print('one\r\ntwo\r\nthree\r\n');
		// Every span is shared; only the size the CRs add keeps it below 1.
		expect(similarity(lf, crlf)).toBeGreaterThanOrEqual(RENAME_THRESHOLD);
	});

	it('never pairs an empty file by similarity', () => {
		expect(similarity(print(''), print(''))).toBe(0);
		expect(similarity(print(''), print('a\n'))).toBe(0);
	});

	it('rules out sizes too far apart to reach the threshold', () => {
		expect(similarity(print('a\n'), print(`a\n${'b\n'.repeat(10)}`))).toBe(0);
	});

	it('cuts a long line into spans, so one edit does not unshare the whole line', () => {
		const long = 'x'.repeat(640);
		const edited = `${'x'.repeat(639)}y`;
		expect(similarity(print(long), print(edited))).toBeGreaterThanOrEqual(0.8);
	});
});

describe('detectRenames', () => {
	it('pairs an exact copy of an empty file, as git does', async () => {
		const renames = await detectRenames(
			[
				{ path: 'a/.gitkeep', oldHash: 'empty', newHash: '' },
				{ path: 'b/.gitkeep', oldHash: '', newHash: 'empty' }
			],
			fingerprintsFromBlobs(async () => Buffer.alloc(0))
		);
		expect([...renames]).toEqual([[1, 0]]);
	});

	it('skips a side whose blob is gone instead of failing the list', async () => {
		const renames = await detectRenames(
			[
				{ path: 'a.ts', oldHash: 'missing', newHash: '' },
				{ path: 'b.ts', oldHash: '', newHash: 'present' }
			],
			fingerprintsFromBlobs(async (hash) => {
				if (hash === 'missing') throw new Error('gone');
				return Buffer.from('content\n');
			})
		);
		expect(renames.size).toBe(0);
	});
});
