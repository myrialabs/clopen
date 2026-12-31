/**
 * Turning a checkpoint's stored hashes into a file list.
 *
 * This is what every AI-change surface counts on: the dot in Files, the gutter
 * in the editor, and the Changes tab all describe the same turn, so a file that
 * this function drops is a change the user is never told about. The cases that
 * matter are the ones where a side is absent — a creation, a deletion, a blob
 * the store no longer has — because each of those used to be either invisible
 * or a diff of nothing.
 */

import { describe, it, expect } from 'bun:test';

import {
	buildTurnFiles,
	statusOf,
	isBinaryBuffer,
	summariseTurnFiles,
	excerptPrompt,
	netChangeRuns,
	netFileChanges,
	summariseNetChanges,
	withoutUndoneFiles,
	statsFromBlobs
} from './turn-changes';
import type { LineStatsSource } from './turn-changes';
import { fingerprintsFromBlobs, type FingerprintSource } from './rename-detection';

/**
 * Line stats and fingerprints over an in-memory blob store, so the tests own
 * their failure modes. Uncached on purpose: the hashes here are labels, not
 * content hashes.
 */
function readerFor(blobs: Record<string, string | Buffer>): [LineStatsSource, FingerprintSource] {
	const read = async (hash: string): Promise<Buffer> => {
		const value = blobs[hash];
		if (value === undefined) throw new Error(`missing blob ${hash}`);
		return Buffer.isBuffer(value) ? value : Buffer.from(value, 'utf8');
	};
	return [statsFromBlobs(read), fingerprintsFromBlobs(read)];
}

/** `count` distinct lines, so similarity is easy to reason about in a test. */
function lines(prefix: string, count: number): string {
	return Array.from({ length: count }, (_, i) => `${prefix} line ${i}\n`).join('');
}

describe('statusOf', () => {
	it('reads a missing old side as a creation and a missing new side as a deletion', () => {
		expect(statusOf('', 'new')).toBe('added');
		expect(statusOf('old', '')).toBe('deleted');
		expect(statusOf('old', 'new')).toBe('modified');
	});
});

describe('isBinaryBuffer', () => {
	it('calls a NUL byte binary and plain text not', () => {
		expect(isBinaryBuffer(Buffer.from([0x68, 0x00, 0x69]))).toBe(true);
		expect(isBinaryBuffer(Buffer.from('hello\nworld', 'utf8'))).toBe(false);
	});
});

describe('buildTurnFiles', () => {
	it('counts a modification with the lines that actually changed', async () => {
		const files = await buildTurnFiles(
			{ 'src/a.ts': { oldHash: 'h1', newHash: 'h2' } },
			...readerFor({ h1: 'a\nb\nc\n', h2: 'a\nB\nc\n' })
		);

		expect(files).toEqual([
			{
				path: 'src/a.ts',
				status: 'modified',
				insertions: 1,
				deletions: 1,
				isBinary: false,
				contentAvailable: true
			}
		]);
	});

	it('counts a created file as all insertions', async () => {
		const [file] = await buildTurnFiles(
			{ 'src/new.ts': { oldHash: '', newHash: 'h2' } },
			...readerFor({ h2: 'one\ntwo\n' })
		);

		expect(file.status).toBe('added');
		expect(file.insertions).toBe(2);
		expect(file.deletions).toBe(0);
	});

	it('reports a deleted file, which a tool-call reading could never see', async () => {
		const [file] = await buildTurnFiles(
			{ 'src/gone.ts': { oldHash: 'h1', newHash: '' } },
			...readerFor({ h1: 'one\ntwo\nthree\n' })
		);

		expect(file.status).toBe('deleted');
		expect(file.insertions).toBe(0);
		expect(file.deletions).toBe(3);
	});

	it('keeps a binary file in the list but does not pretend to count its lines', async () => {
		const [file] = await buildTurnFiles(
			{ 'assets/logo.png': { oldHash: 'h1', newHash: 'h2' } },
			...readerFor({ h1: Buffer.from([0x89, 0x00, 0x01]), h2: Buffer.from([0x89, 0x00, 0x02]) })
		);

		expect(file.isBinary).toBe(true);
		expect(file.insertions).toBe(0);
		expect(file.deletions).toBe(0);
		expect(file.contentAvailable).toBe(true);
	});

	it('keeps the row when a blob is gone, flagged so the UI can say why', async () => {
		const [file] = await buildTurnFiles(
			{ 'src/a.ts': { oldHash: 'missing', newHash: 'h2' } },
			...readerFor({ h2: 'a\n' })
		);

		expect(file.status).toBe('modified');
		expect(file.contentAvailable).toBe(false);
		expect(file.insertions).toBe(0);
		expect(file.deletions).toBe(0);
	});

	it('orders files by path, so a refetch does not move rows under the cursor', async () => {
		const files = await buildTurnFiles(
			{
				'src/z.ts': { oldHash: '', newHash: 'h' },
				'src/a.ts': { oldHash: '', newHash: 'h' },
				'README.md': { oldHash: '', newHash: 'h' }
			},
			...readerFor({ h: 'x\n' })
		);

		expect(files.map((f) => f.path)).toEqual(['README.md', 'src/a.ts', 'src/z.ts']);
	});

	it('answers an empty turn with an empty list', async () => {
		expect(await buildTurnFiles({}, ...readerFor({}))).toEqual([]);
	});
});

describe('summariseTurnFiles', () => {
	it('adds up a turn for its header', async () => {
		const files = await buildTurnFiles(
			{
				'src/a.ts': { oldHash: 'h1', newHash: 'h2' },
				'src/b.ts': { oldHash: '', newHash: 'h3' }
			},
			...readerFor({ h1: 'a\n', h2: 'b\n', h3: 'c\nd\n' })
		);

		expect(summariseTurnFiles(files)).toEqual({
			filesChanged: 2,
			insertions: 3,
			deletions: 1
		});
	});
});

describe('excerptPrompt', () => {
	it('returns a short prompt whole, trimmed', () => {
		expect(excerptPrompt('  make the theme green  ', 20)).toBe('make the theme green');
	});

	it('marks a cut prompt, so a row never reads as the whole question', () => {
		expect(excerptPrompt('abcdefghij', 5)).toBe('abcde…');
	});

	it('does not leave the ellipsis hanging off a space', () => {
		expect(excerptPrompt('abc def ghi', 4)).toBe('abc…');
	});

	it('answers empty for an empty prompt', () => {
		expect(excerptPrompt('   ', 10)).toBe('');
	});
});

describe('netChangeRuns', () => {
	it('folds a file edited in several turns into one change', () => {
		const runs = netChangeRuns([
			{ 'a.ts': { oldHash: 'v1', newHash: 'v2' } },
			{ 'a.ts': { oldHash: 'v2', newHash: 'v3' } }
		]);
		expect(runs.get('a.ts')).toEqual([{ oldHash: 'v1', newHash: 'v3' }]);
	});

	it('drops a file a later turn put back the way it was', () => {
		const runs = netChangeRuns([
			{ 'tmp.ts': { oldHash: '', newHash: 'x' }, 'b.ts': { oldHash: 'b1', newHash: 'b2' } },
			{ 'tmp.ts': { oldHash: 'x', newHash: '' }, 'b.ts': { oldHash: 'b2', newHash: 'b1' } }
		]);
		expect(runs.size).toBe(0);
	});

	it('breaks the run where something else changed the file between turns', () => {
		const runs = netChangeRuns([
			{ 'a.ts': { oldHash: 'v1', newHash: 'v2' } },
			{ 'a.ts': { oldHash: 'user-edit', newHash: 'v3' } }
		]);
		expect(runs.get('a.ts')).toEqual([
			{ oldHash: 'v1', newHash: 'v2' },
			{ oldHash: 'user-edit', newHash: 'v3' }
		]);
	});
});

describe('summariseNetChanges', () => {
	it('counts lines once for a file touched by many turns', async () => {
		const read = readerFor({ v1: 'a\n', v2: 'a\nb\n', v3: 'a\nb\nc\n' });
		const net = await summariseNetChanges(
			[
				{ 'a.ts': { oldHash: 'v1', newHash: 'v2' } },
				{ 'a.ts': { oldHash: 'v2', newHash: 'v3' } }
			],
			...read
		);
		expect(net).toEqual({ filesChanged: 1, insertions: 2, deletions: 0 });
	});

	it('adds up each run of a broken history, without the gap between them', async () => {
		const read = readerFor({ v1: 'a\n', v2: 'a\nb\n', u: 'x\n', v3: 'x\ny\n' });
		const net = await summariseNetChanges(
			[
				{ 'a.ts': { oldHash: 'v1', newHash: 'v2' } },
				{ 'a.ts': { oldHash: 'u', newHash: 'v3' } }
			],
			...read
		);
		expect(net).toEqual({ filesChanged: 1, insertions: 2, deletions: 0 });
	});

	it('counts a file moved across turns once, with only the lines the move changed', async () => {
		const body = lines('body', 10);
		const read = readerFor({ old: body, moved: `${body}extra\n` });
		const net = await summariseNetChanges(
			[
				{ 'src/a.ts': { oldHash: 'old', newHash: '' } },
				{ 'lib/a.ts': { oldHash: '', newHash: 'moved' } }
			],
			...read
		);
		expect(net).toEqual({ filesChanged: 1, insertions: 1, deletions: 0 });
	});

	it('matches git diff -M on a refactor that moves files and changes others', async () => {
		const blobs: Record<string, string> = { m1: 'a\n', m2: 'b\n' };
		const turn: Record<string, { oldHash: string; newHash: string }> = {
			'src/kept.ts': { oldHash: 'm1', newHash: 'm2' }
		};
		for (let i = 0; i < 5; i++) {
			blobs[`f${i}`] = lines(`file ${i}`, 8);
			turn[`old/f${i}.ts`] = { oldHash: `f${i}`, newHash: '' };
			turn[`new/f${i}.ts`] = { oldHash: '', newHash: `f${i}` };
		}
		const net = await summariseNetChanges([turn], ...readerFor(blobs));
		// git: 5 × R100 plus one M — six entries, one line in and one out.
		expect(net).toEqual({ filesChanged: 6, insertions: 1, deletions: 1 });
	});
});

describe('rename detection', () => {
	it('folds a pure move into one renamed row with nothing counted', async () => {
		const body = lines('same', 12);
		const files = await buildTurnFiles(
			{
				'src/old/name.ts': { oldHash: 'h', newHash: '' },
				'src/new/name.ts': { oldHash: '', newHash: 'h' }
			},
			...readerFor({ h: body })
		);

		expect(files).toEqual([
			{
				path: 'src/new/name.ts',
				oldPath: 'src/old/name.ts',
				status: 'renamed',
				insertions: 0,
				deletions: 0,
				isBinary: false,
				contentAvailable: true
			}
		]);
		expect(summariseTurnFiles(files).filesChanged).toBe(1);
	});

	it('pairs a move that also edited the file, counting only the edit', async () => {
		const before = lines('kept', 10);
		const after = `${lines('kept', 8)}changed one\nchanged two\n`;
		const files = await buildTurnFiles(
			{
				'a/util.ts': { oldHash: 'before', newHash: '' },
				'b/helpers.ts': { oldHash: '', newHash: 'after' }
			},
			...readerFor({ before, after })
		);

		expect(files).toHaveLength(1);
		expect(files[0]).toMatchObject({
			path: 'b/helpers.ts',
			oldPath: 'a/util.ts',
			status: 'renamed',
			insertions: 2,
			deletions: 2
		});
	});

	it('keeps an unrelated deletion and creation apart', async () => {
		const files = await buildTurnFiles(
			{
				'src/gone.ts': { oldHash: 'x', newHash: '' },
				'src/fresh.ts': { oldHash: '', newHash: 'y' }
			},
			...readerFor({ x: lines('old stuff', 6), y: lines('new stuff', 6) })
		);

		expect(files.map((file) => [file.path, file.status, file.oldPath])).toEqual([
			['src/fresh.ts', 'added', undefined],
			['src/gone.ts', 'deleted', undefined]
		]);
		expect(files.find((file) => file.status === 'deleted')?.deletions).toBe(6);
		expect(files.find((file) => file.status === 'added')?.insertions).toBe(6);
	});

	it('leaves a pair under half shared content as a deletion and a creation', async () => {
		// 4 of 10 lines survive: below git's 50% threshold.
		const files = await buildTurnFiles(
			{
				'a.ts': { oldHash: 'x', newHash: '' },
				'b.ts': { oldHash: '', newHash: 'y' }
			},
			...readerFor({ x: lines('shared', 10), y: `${lines('shared', 4)}${lines('other', 6)}` })
		);

		expect(files.map((file) => file.status).sort()).toEqual(['added', 'deleted']);
	});

	it('gives each identical copy one source, preferring the same file name', async () => {
		const body = lines('dup', 5);
		const files = await buildTurnFiles(
			{
				'one/index.ts': { oldHash: 'h', newHash: '' },
				'two/index.ts': { oldHash: '', newHash: 'h' },
				'two/other.ts': { oldHash: '', newHash: 'h' }
			},
			...readerFor({ h: body })
		);

		expect(files.map((file) => [file.path, file.status, file.oldPath])).toEqual([
			['two/index.ts', 'renamed', 'one/index.ts'],
			['two/other.ts', 'added', undefined]
		]);
	});

	it('does not pair a modified file, even when its content matches', async () => {
		const body = lines('x', 5);
		const files = await buildTurnFiles(
			{
				'a.ts': { oldHash: 'h', newHash: 'h2' },
				'b.ts': { oldHash: '', newHash: 'h' }
			},
			...readerFor({ h: body, h2: `${body}y\n` })
		);

		expect(files.map((file) => file.status)).toEqual(['modified', 'added']);
	});
});

describe('netFileChanges', () => {
	it('lists a file once, from before the chat to its last change', async () => {
		const files = await netFileChanges(
			[
				{ 'a.ts': { oldHash: '1', newHash: '2' }, 'gone.ts': { oldHash: '', newHash: '1' } },
				{ 'a.ts': { oldHash: '2', newHash: '3' }, 'gone.ts': { oldHash: '1', newHash: '' } }
			],
			...readerFor({ 1: 'a\n', 2: 'a\nb\n', 3: 'a\nb\nc\n' })
		);
		expect(files).toMatchObject([{ path: 'a.ts', status: 'modified', oldHash: '1', newHash: '3', insertions: 2, deletions: 0 }]);
	});

	it('keeps one row for a file someone else edited in between', async () => {
		const files = await netFileChanges(
			[{ 'a.ts': { oldHash: '', newHash: '1' } }, { 'a.ts': { oldHash: '2', newHash: '3' } }],
			...readerFor({ 1: 'a\n', 2: 'a\nb\n', 3: 'a\nb\nc\n' })
		);
		expect(files).toMatchObject([{ path: 'a.ts', status: 'added', oldHash: '', newHash: '3', insertions: 2 }]);
	});
});

describe('withoutUndoneFiles', () => {
	it('drops a file up to its undo and keeps what came after', () => {
		const change = (oldHash: string, newHash: string) => ({ oldHash, newHash });
		expect(withoutUndoneFiles(
			[{ a: change('1', '2'), b: change('1', '2') }, { a: change('2', '3') }, { a: change('1', '4') }],
			[undefined, { a: change('3', '1') }, undefined]
		)).toEqual([{ b: change('1', '2') }, {}, { a: change('1', '4') }]);
	});
});
