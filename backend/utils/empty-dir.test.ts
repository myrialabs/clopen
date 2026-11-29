import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { emptyDirectory } from './empty-dir';

describe('emptyDirectory', () => {
	test('removes what is inside, keeps the folder and what it is told to', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'clopen-empty-'));
		mkdirSync(join(dir, 'nested', 'deeper'), { recursive: true });
		writeFileSync(join(dir, 'nested', 'deeper', 'a'), 'x');
		writeFileSync(join(dir, 'app.db'), 'x');
		writeFileSync(join(dir, 'server.json'), '{}');
		await emptyDirectory(dir, ['server.json']);
		expect(existsSync(dir)).toBe(true);
		expect(readdirSync(dir)).toEqual(['server.json']);
	});

	test('creates the folder when it is missing', async () => {
		const dir = join(mkdtempSync(join(tmpdir(), 'clopen-empty-')), 'gone');
		await emptyDirectory(dir);
		expect(existsSync(dir)).toBe(true);
	});
});
