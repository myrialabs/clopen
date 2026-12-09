/**
 * The snapshot scan: what it skips, and what it admits it could not read.
 *
 * A directory the scan could not list is not a directory whose files were
 * deleted, and the snapshot can only tell the two apart if the scan says so.
 *
 * A checkpoint scan also takes what git ignores — `.env`, local config — minus
 * generated output, files a running process keeps rewriting, and folders too
 * big to hash every turn, with `.clopenignore` having the last word.
 */

import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { mkdtemp, rm, writeFile, mkdir, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { scanSnapshotFiles } from './gitignore';
import { CheckpointRules, MAX_IGNORED_FILES } from './checkpoint-rules';
import { execGit } from '../git/git-executor';

let root: string;

async function write(file: string, content = 'x'): Promise<void> {
	await mkdir(path.dirname(path.join(root, file)), { recursive: true });
	await writeFile(path.join(root, file), content);
}

const relative = (files: string[]) => files.map((f) => path.relative(root, f).replace(/\\/g, '/')).sort();

beforeEach(async () => {
	root = await mkdtemp(path.join(tmpdir(), 'clopen-scan-'));
});

afterEach(async () => {
	await chmod(path.join(root, 'locked'), 0o755).catch(() => {});
	await rm(root, { recursive: true, force: true });
});

describe('scanSnapshotFiles without git', () => {
	it('prunes generated directories by name, by manifest and by signature', async () => {
		await write('src/app.ts');
		await write('dist/app.js');
		await write('Cargo.toml');
		await write('target/debug/app');
		await write('env/pyvenv.cfg');
		await write('env/lib/site.py');

		const { files } = await scanSnapshotFiles(root, { pruneGenerated: true });
		expect(relative(files)).toEqual(['Cargo.toml', 'src/app.ts']);
	});

	it('keeps them when not asked to prune', async () => {
		await write('src/app.ts');
		await write('dist/app.js');

		const { files } = await scanSnapshotFiles(root);
		expect(relative(files)).toEqual(['dist/app.js', 'src/app.ts']);
	});

	it('reports a directory it could not read', async () => {
		await write('src/app.ts');
		await write('locked/secret.ts');
		await chmod(path.join(root, 'locked'), 0o000);

		const scan = await scanSnapshotFiles(root, { pruneGenerated: true });
		expect(relative(scan.files)).toEqual(['src/app.ts']);
		expect(scan.incomplete).toEqual(['locked/']);
	});
});

async function checkpointScan() {
	return scanSnapshotFiles(root, { pruneGenerated: true, checkpoint: await CheckpointRules.load(root) });
}

async function initGit(): Promise<void> {
	const result = await execGit(['init', '-b', 'main', '.'], root);
	if (result.exitCode !== 0) throw new Error(result.stderr);
}

const IGNORE = ['.env*', 'local.properties', 'notes/', 'node_modules/', 'dist/', '*.log', 'logs/', 'dev.db', 'dev.db-wal', '.venv/', ''].join('\n');

async function writeIgnoredSet(): Promise<void> {
	await write('.gitignore', IGNORE);
	await write('src/app.ts');
	await write('.env');
	await write('.env.local');
	await write('local.properties');
	await write('notes/todo.md');
	await write('node_modules/pkg/index.js');
	await write('dist/app.js');
	await write('server.log');
	await write('logs/today.txt');
	await write('dev.db');
	await write('dev.db-wal');
	await write('.venv/pyvenv.cfg');
}

const KEPT = ['.env', '.env.local', '.gitignore', 'local.properties', 'notes/todo.md', 'src/app.ts'];

describe('checkpoint scan', () => {
	it('keeps what git ignores, minus generated output and churn', async () => {
		await initGit();
		await writeIgnoredSet();

		const { files } = await checkpointScan();
		expect(relative(files)).toEqual(KEPT);
	});

	it('agrees without git', async () => {
		await writeIgnoredSet();

		const { files } = await checkpointScan();
		expect(relative(files)).toEqual(KEPT);
	});

	it('is still only what git keeps when not scanning for a checkpoint', async () => {
		await initGit();
		await writeIgnoredSet();

		const { files } = await scanSnapshotFiles(root, { pruneGenerated: true });
		expect(relative(files)).toEqual(['.gitignore', 'src/app.ts']);
	});

	it('lets .clopenignore leave files out and bring skipped ones back', async () => {
		await initGit();
		await writeIgnoredSet();
		await write('src/huge.json');
		await write('.clopenignore', ['notes/', 'src/huge.json', '!dev.db', '!logs/', ''].join('\n'));

		const { files } = await checkpointScan();
		expect(relative(files)).toEqual(
			['.clopenignore', '.env', '.env.local', '.gitignore', 'dev.db', 'local.properties', 'logs/today.txt', 'src/app.ts']
		);
	});

	it('keeps a committed file inside a churn folder', async () => {
		await initGit();
		await write('.gitignore', 'logs/*\n!logs/README.md\n');
		await write('logs/README.md');
		await write('logs/today.txt');

		const { files } = await checkpointScan();
		expect(relative(files)).toEqual(['.gitignore', 'logs/README.md']);
	});

	it('leaves out an ignored folder too big to keep, and says so', async () => {
		await initGit();
		await write('.gitignore', 'uploads/\n');
		await mkdir(path.join(root, 'uploads'));
		await Promise.all(
			Array.from({ length: MAX_IGNORED_FILES + 1 }, (_, index) => writeFile(path.join(root, 'uploads', `${index}.txt`), 'x'))
		);

		const scan = await checkpointScan();
		expect(relative(scan.files)).toEqual(['.gitignore']);
		expect(scan.skipped).toEqual(['uploads/']);
	});
});
