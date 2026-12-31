/**
 * Undo and restore on a real folder, one situation each. Most of these lost or
 * mixed up someone's files once: a file the undo had no business touching was
 * deleted, or one it could not restore was reported as restored.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'bun:test';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { initializeDatabase, closeDatabase, getDatabase } from '../database/index';
import { projectQueries, sessionQueries, messageQueries, snapshotQueries, fileHistoryQueries } from '../database/queries';
import { execGit } from '../git/git-executor';
import { getClopenDir } from '../utils/paths';
import { blobStore } from './blob-store';
import { snapshotService } from './snapshot-service';
import { pendingSessionUndo, previewSessionRestore, redoSessionFiles, restoreSessionTo, undoSessionFiles, undoSessionRestore } from './restore';
import { netChangeRuns, withoutUndoneFiles } from './turn-changes';
import { INITIAL_NODE_ID } from './helpers';
import type { RestoreChoice } from '$shared/types/restore';
import type { SessionScopedChanges } from '$shared/types/database/schema';
import type { UnifiedMessage } from '$shared/types/unified';

let root: string;
let projectId: string;
let chats: string[];
let ends: Map<string, string>;

const tick = (ms = 15) => new Promise((resolve) => setTimeout(resolve, ms));
/** Longer than the slack around a tool call. */
const apart = () => tick(1100);
const at = (file: string) => path.join(root, file);
const read = (file: string) => fs.readFile(at(file), 'utf8').catch(() => null);
const git = async (...args: string[]) => {
	const result = await execGit(args, root);
	if (result.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
};
async function write(file: string, content: string | Buffer): Promise<void> {
	await fs.mkdir(path.dirname(at(file)), { recursive: true });
	await fs.writeFile(at(file), content);
}
async function commit(message = 'commit'): Promise<void> {
	await git('add', '.');
	await git('commit', '-m', message);
}

function newChat(): string {
	const id = sessionQueries.create({
		project_id: projectId, title: 'undo', started_at: new Date().toISOString()
	} as Parameters<typeof sessionQueries.create>[0]).id;
	chats.push(id);
	return id;
}

async function say(chat: string, type: 'user' | 'assistant', content: unknown[]): Promise<string> {
	await tick(3);
	const id = messageQueries.create({
		session_id: chat,
		parent_message_id: ends.get(chat),
		message: { type, content, parent: { toolUseId: null } } as unknown as UnifiedMessage
	}).id;
	ends.set(chat, id);
	sessionQueries.updateHead(chat, id);
	return id;
}
const text = (words: string) => [{ type: 'text', text: words }];

let calls = 0;
/** Run `work` as one tool call of the chat's turn. */
async function tool(chat: string, work: () => Promise<unknown>, input: unknown = {}): Promise<void> {
	const id = `call-${calls++}`;
	snapshotService.observeEngineOutput(chat, { type: 'stream_event' });
	snapshotService.observeEngineOutput(chat, { type: 'assistant', content: [{ type: 'tool_use', id, input }] });
	await work();
	snapshotService.observeEngineOutput(chat, { type: 'user', content: [{ type: 'tool_result', toolUseId: id }] });
}

async function begin(chat: string, content = text('do it')): Promise<string> {
	const id = await say(chat, 'user', content);
	await snapshotService.beginTurn(root, projectId, chat);
	await snapshotService.noteTurnMessage(chat, id);
	await tick();
	return id;
}
async function finish(chat: string, message: string): Promise<void> {
	await tick();
	await say(chat, 'assistant', text('done'));
	await snapshotService.captureSnapshot(root, projectId, chat, message);
	await tick();
}
/** A whole turn whose work is one tool call. Returns the message that asked for it. */
async function turn(chat: string, work: () => Promise<unknown>, content = text('do it')): Promise<string> {
	const id = await begin(chat, content);
	await tool(chat, work);
	await finish(chat, id);
	return id;
}

const before = (message: string) => messageQueries.getById(message)!.parent_message_id || INITIAL_NODE_ID;
const undo = (chat: string, message: string, choice?: RestoreChoice) => restoreSessionTo(chat, before(message), choice);
const listed = async (chat: string, message: string) =>
	(await previewSessionRestore(chat, before(message))).items.map((item) => `${item.path} ${item.state}`);
const recorded = (message: string) => JSON.parse((snapshotQueries.getByMessageId(message)?.session_changes as string) || '{}') as SessionScopedChanges;

beforeAll(async () => { await initializeDatabase(); });
afterAll(() => closeDatabase());

beforeEach(async () => {
	chats = [];
	ends = new Map();
	root = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'clopen-scenario-')));
	const now = new Date().toISOString();
	projectId = projectQueries.create({ name: 'undo-scenarios', path: root, created_at: now, last_opened_at: now }).id;
	await git('init', '-b', 'main', '.');
	await git('config', 'user.email', 'test@example.com');
	await git('config', 'user.name', 'Test');
	await git('config', 'commit.gpgsign', 'false');
	await write('a.ts', 'a1\n');
	await write('b.ts', 'b1\n');
	await commit('init');
});

afterEach(async () => {
	const db = getDatabase();
	for (const chat of chats) {
		snapshotService.clearSessionBaseline(chat);
		fileHistoryQueries.removeSession(chat);
		db.prepare('DELETE FROM message_snapshots WHERE session_id = ?').run(chat);
		db.prepare('DELETE FROM checkpoint_tree_state WHERE session_id = ?').run(chat);
		db.prepare('DELETE FROM messages WHERE session_id = ?').run(chat);
		db.prepare('DELETE FROM chat_sessions WHERE id = ?').run(chat);
	}
	projectQueries.deleteProject(projectId);
	await fs.rm(root, { recursive: true, force: true });
});

describe('files that were there all along are not the AI\'s', () => {
	it('keeps an ignored file after the AI edits .gitignore', async () => {
		await write('.gitignore', '*.db\n');
		await commit();
		await write('dev.db', 'data');
		const chat = newChat();
		const message = await turn(chat, () => write('.gitignore', '\n'));
		expect(Object.keys(recorded(message))).toEqual(['.gitignore']);
		await undo(chat, message);
		expect(await read('dev.db')).toBe('data');
		expect(await read('.gitignore')).toBe('*.db\n');
	});

	it('keeps a folder .clopenignore left out after the AI removes that file', async () => {
		await write('.clopenignore', 'private/\n');
		await write('private/key.txt', 'mine');
		const chat = newChat();
		const message = await turn(chat, () => fs.rm(at('.clopenignore')));
		await undo(chat, message);
		expect(await read('private/key.txt')).toBe('mine');
	});

	it('keeps a large build/ after the AI runs git init', async () => {
		await fs.rm(at('.git'), { recursive: true });
		for (let i = 0; i < 301; i++) await write(`build/${i}.js`, 'output');
		await write('build/webpack.js', 'source');
		const chat = newChat();
		const message = await turn(chat, () => git('init', '.'));
		await undo(chat, message);
		expect(await read('build/webpack.js')).toBe('source');
	});

	it('does not delete a file that was too large to keep and got small', async () => {
		await write('.gitignore', 'data.json\n');
		await write('data.json', Buffer.alloc(6_000_000, 65));
		const chat = newChat();
		const message = await turn(chat, () => write('data.json', 'small'));
		await undo(chat, message);
		expect(await read('data.json')).toBe('small');
	});

});

describe('names and folders', () => {
	it('survives a rename that only changes letter case', async () => {
		await fs.rm(at('.git'), { recursive: true });
		await write('Foo.ts', 'precious');
		const chat = newChat();
		const message = await turn(chat, () => fs.rename(at('Foo.ts'), at('foo.ts')));
		await undo(chat, message);
		expect((await fs.readdir(root)).filter((name) => /^foo\.ts$/i.test(name))).toEqual(['Foo.ts']);
		expect(await read('Foo.ts')).toBe('precious');
	});

	it('puts a file back where a folder is now, and a folder where a file is', async () => {
		await write('conf', 'a file');
		await write('lib/x.ts', 'x');
		const chat = newChat();
		const message = await turn(chat, async () => {
			await fs.rm(at('conf'));
			await write('conf/x.json', '{}');
			await fs.rm(at('lib'), { recursive: true });
			await write('lib', 'a file now');
		});
		await undo(chat, message);
		expect(await read('conf')).toBe('a file');
		expect(await read('lib/x.ts')).toBe('x');
	});
});

describe('the user works at the same time', () => {
	it('keeps a file saved in Clopen in the middle of a tool call', async () => {
		const chat = newChat();
		const message = await turn(chat, async () => {
			await write('a.ts', 'ai\n');
			await snapshotService.asUser([at('notes.md')], () => write('notes.md', 'mine'));
		});
		expect(Object.keys(recorded(message))).toEqual(['a.ts']);
		await undo(chat, message);
		expect(await read('a.ts')).toBe('a1\n');
		expect(await read('notes.md')).toBe('mine');
	});

	it('goes back to the user\'s version of a file the AI edited after them', async () => {
		const chat = newChat();
		const message = await turn(chat, async () => {
			await snapshotService.asUser([at('a.ts')], () => write('a.ts', 'mine\n'));
			await write('a.ts', 'mine\nai\n');
		});
		await undo(chat, message);
		expect(await read('a.ts')).toBe('mine\n');
	});

	it('keeps a file the user edited after the AI did', async () => {
		const chat = newChat();
		const message = await turn(chat, async () => {
			await write('a.ts', 'ai\n');
			await snapshotService.asUser([at('a.ts')], () => write('a.ts', 'ai\nmine\n'));
		});
		expect(await listed(chat, message)).toEqual(['a.ts changed']);
		await undo(chat, message);
		expect(await read('a.ts')).toBe('ai\nmine\n');
	});

	it('asks about a file saved in another program while no tool ran', async () => {
		const chat = newChat();
		const message = await begin(chat);
		await tool(chat, () => write('a.ts', 'ai\n'));
		await apart();
		snapshotService.observeEngineOutput(chat, { type: 'stream_event' });
		await write('notes.md', 'mine');
		await finish(chat, message);
		expect(await listed(chat, message)).toEqual(['a.ts ready', 'notes.md unsure']);
		await undo(chat, message);
		expect(await read('notes.md')).toBe('mine');
		expect(await read('a.ts')).toBe('a1\n');
	});

	it('still counts what a background command of the AI writes', async () => {
		const chat = newChat();
		const message = await begin(chat);
		await tool(chat, async () => {});
		snapshotService.observeEngineOutput(chat, { type: 'background_work', tasks: [{ id: 'x' }] });
		await apart();
		await write('generated.ts', 'g');
		snapshotService.observeEngineOutput(chat, { type: 'background_work', tasks: [] });
		await finish(chat, message);
		expect(await listed(chat, message)).toEqual(['generated.ts ready']);
	});

	it('neither touches nor lists what the user did between turns', async () => {
		const chat = newChat();
		const message = await turn(chat, () => write('a.ts', 'ai\n'));
		await write('b.ts', 'mine\n');
		await write('new.md', 'mine');
		expect(await listed(chat, message)).toEqual(['a.ts ready']);
		await undo(chat, message);
		expect(await read('b.ts')).toBe('mine\n');
		expect(await read('new.md')).toBe('mine');
	});
});

describe('two chats in one folder', () => {
	it('neither touches nor lists the other chat\'s files', async () => {
		const mine = newChat();
		const other = newChat();
		const message = await turn(mine, () => write('a.ts', 'mine\n'));
		await turn(other, async () => { await write('b.ts', 'other\n'); await write('c.ts', 'other'); });
		expect(await listed(mine, message)).toEqual(['a.ts ready']);
		await undo(mine, message);
		expect(await read('b.ts')).toBe('other\n');
		expect(await read('c.ts')).toBe('other');
	});

	it('keeps a file the other chat built on', async () => {
		const mine = newChat();
		const other = newChat();
		const message = await turn(mine, () => write('a.ts', 'mine\n'));
		await turn(other, () => write('a.ts', 'mine\nother\n'));
		expect(await listed(mine, message)).toEqual(['a.ts changed']);
	});

	it('tells their files apart by name when both work at the same moment', async () => {
		const one = newChat();
		const two = newChat();
		const first = await begin(one);
		const second = await begin(two);
		await tool(one, () => tool(two, async () => {
			await write('one.ts', '1');
			await write('two.ts', '2');
			await write('nobody.ts', '?');
		}, { file_path: at('two.ts') }), { file_path: at('one.ts') });
		await finish(one, first);
		await finish(two, second);
		expect(await listed(one, first)).toEqual(['nobody.ts unsure', 'one.ts ready']);
		await undo(one, first);
		expect(await read('two.ts')).toBe('2');
		expect(await read('one.ts')).toBeNull();
		expect(await read('nobody.ts')).toBe('?');
	});

	it('does not count an undo in one chat as work of the other', async () => {
		const one = newChat();
		const two = newChat();
		const first = await turn(one, () => write('one.ts', '1'));
		const second = await begin(two);
		await tool(two, async () => {
			await write('two.ts', '2');
			await undo(one, first);
		});
		await finish(two, second);
		expect(Object.keys(recorded(second))).toEqual(['two.ts']);
	});
});

describe('committed work', () => {
	it('stays when a new branch was started from it', async () => {
		const chat = newChat();
		await git('checkout', '-b', 'feature-1');
		const message = await turn(chat, async () => { await write('a.ts', 'feature 1\n'); await write('new.ts', 'n'); await fs.rm(at('b.ts')); });
		await commit('feature 1');
		await git('checkout', '-b', 'feature-2');
		await write('wip.ts', 'mine');
		expect(await listed(chat, message)).toEqual(['a.ts committed', 'b.ts committed', 'new.ts committed']);
		await undo(chat, message);
		expect(await read('a.ts')).toBe('feature 1\n');
		expect(await read('new.ts')).toBe('n');
		expect(await read('b.ts')).toBeNull();
		expect(await read('wip.ts')).toBe('mine');
	});

	it('stays when it was merged to main, unless ticked', async () => {
		const chat = newChat();
		await git('checkout', '-b', 'feature');
		const message = await turn(chat, () => write('a.ts', 'feature\n'));
		await commit('feature');
		await git('checkout', 'main');
		await git('merge', '--no-ff', '-m', 'merge', 'feature');
		await undo(chat, message);
		expect(await read('a.ts')).toBe('feature\n');
		await restoreSessionTo(chat, message);
		await undo(chat, message, { paths: ['a.ts'] });
		expect(await read('a.ts')).toBe('a1\n');
	});

	it('does not bring a branch\'s version into another branch', async () => {
		const chat = newChat();
		await git('checkout', '-b', 'feature');
		await turn(chat, () => write('a.ts', 'step 1\n'));
		const message = await turn(chat, () => write('a.ts', 'step 2\n'));
		await commit('feature');
		await git('checkout', 'main');
		await undo(chat, message);
		expect(await read('a.ts')).toBe('a1\n');
	});

	it('still brings back an ignored file the AI deleted', async () => {
		await write('.gitignore', '.env\n');
		await commit();
		await write('.env', 'KEY=1');
		const chat = newChat();
		const message = await turn(chat, () => fs.rm(at('.env')));
		await undo(chat, message);
		expect(await read('.env')).toBe('KEY=1');
	});
});

describe('moving through the chat', () => {
	it('keeps the work of a message that was only a picture', async () => {
		const chat = newChat();
		await turn(chat, () => write('a.ts', 'a2\n'));
		await turn(chat, () => write('from-picture.ts', 'p'), [{ type: 'image', mediaType: 'image/png', data: 'aa' }] as never);
		const last = await turn(chat, () => write('c.ts', 'c'));
		await undo(chat, last);
		expect(await read('from-picture.ts')).toBe('p');
		expect(await read('c.ts')).toBeNull();
	});

	it('goes forward again and over to another branch of the chat', async () => {
		const chat = newChat();
		const first = await turn(chat, () => write('a.ts', 'a2\n'));
		const second = await turn(chat, () => write('b.ts', 'b2\n'));
		await undo(chat, second);
		ends.set(chat, sessionQueries.getHead(chat)!);
		const other = await turn(chat, () => write('c.ts', 'c'));
		await restoreSessionTo(chat, second);
		expect([await read('b.ts'), await read('c.ts')]).toEqual(['b2\n', null]);
		await restoreSessionTo(chat, other);
		expect([await read('b.ts'), await read('c.ts')]).toEqual(['b1\n', 'c']);
		await undo(chat, first);
		expect([await read('a.ts'), await read('c.ts')]).toEqual(['a1\n', null]);
	});

	it('keeps what the user did after an undo when it is taken back', async () => {
		const chat = newChat();
		const message = await turn(chat, async () => { await write('a.ts', 'ai\n'); await write('b.ts', 'ai\n'); });
		await undo(chat, message);
		await write('a.ts', 'mine\n');
		expect(await undoSessionRestore(chat)).toEqual({ filesRestored: 1, kept: ['a.ts'] });
		expect(await read('a.ts')).toBe('mine\n');
		expect(await read('b.ts')).toBe('ai\n');
	});

	it('offers a deleted .env in the timeline only', async () => {
		await write('.gitignore', '.env\n');
		await commit();
		await write('.env', 'KEY=1');
		const chat = newChat();
		const first = await turn(chat, () => write('a.ts', 'a2\n'));
		await fs.rm(at('.env'));
		await fs.rm(at('b.ts'));
		await turn(chat, () => write('a.ts', 'a3\n'));
		expect((await previewSessionRestore(chat, first)).deleted).toEqual([]);
		const { deleted } = await previewSessionRestore(chat, first, true);
		expect(deleted.map((file) => [file.path, file.checked])).toEqual([['.env', true], ['b.ts', false]]);
		const result = await restoreSessionTo(chat, first, { paths: ['a.ts', '.env'] });
		expect(result.broughtBack).toBe(1);
		expect([await read('.env'), await read('a.ts'), await read('b.ts')]).toEqual(['KEY=1', 'a2\n', null]);
	});
});

describe('when a file cannot be put back', () => {
	it('leaves the chat where it is when the folder is gone', async () => {
		const chat = newChat();
		const message = await turn(chat, () => write('a.ts', 'ai\n'));
		const head = sessionQueries.getHead(chat);
		await fs.rename(root, `${root}-away`);
		try {
			await expect(undo(chat, message)).rejects.toThrow('not available');
			expect(await fs.stat(root).catch(() => null)).toBeNull();
		} finally {
			await fs.rename(`${root}-away`, root);
		}
		expect(sessionQueries.getHead(chat)).toBe(head);
	});

	it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('says so for a file it may not write', async () => {
		const chat = newChat();
		const message = await turn(chat, async () => { await write('a.ts', 'ai\n'); await write('b.ts', 'ai\n'); });
		await fs.chmod(at('a.ts'), 0o444);
		expect(await listed(chat, message)).toEqual(['a.ts unavailable', 'b.ts ready']);
		const result = await undo(chat, message);
		expect([result.filesRestored, result.kept]).toEqual([1, 1]);
	});

	it('says so for a damaged copy, and saves a good one next time', async () => {
		await write('a.ts', `unique ${root}`);
		const chat = newChat();
		const message = await turn(chat, () => write('a.ts', 'ai\n'));
		const hash = recorded(message)['a.ts'].oldHash;
		await fs.writeFile(path.join(getClopenDir(), 'snapshots/blobs', hash.slice(0, 2), `${hash}.gz`), 'half');
		expect(await listed(chat, message)).toEqual(['a.ts unavailable']);
		await blobStore.storeBlob(Buffer.from(`unique ${root}`));
		expect(await listed(chat, message)).toEqual(['a.ts ready']);
		await blobStore.deleteBlobs([hash]);
	});

	it('says so for a chat whose file history was cleaned up, also after new messages', async () => {
		const chat = newChat();
		const message = await turn(chat, () => write('a.ts', 'ai\n'));
		snapshotQueries.deleteBySessionId(chat);
		await tick();
		getDatabase().prepare('UPDATE chat_sessions SET file_history_cleared_at = ? WHERE id = ?').run(new Date().toISOString(), chat);
		await tick();
		const later = await turn(chat, () => write('b.ts', 'ai\n'));
		expect((await previewSessionRestore(chat, before(message))).historyCleared).toBe(true);
		expect((await previewSessionRestore(chat, before(later))).historyCleared).toBe(false);
	});
});

describe('what a file is besides its content', () => {
	const mode = async (file: string) => ((await fs.lstat(at(file))).mode & 0o777).toString(8);

	it.skipIf(process.platform === 'win32')('keeps a script runnable and a private file private', async () => {
		await write('.gitignore', '.env\n');
		await write('run.sh', '#!/bin/sh\n');
		await fs.chmod(at('run.sh'), 0o755);
		await commit();
		await write('.env', 'KEY=1');
		await fs.chmod(at('.env'), 0o600);
		const chat = newChat();
		const message = await turn(chat, async () => { await fs.rm(at('run.sh')); await fs.rm(at('.env')); });
		await undo(chat, message);
		expect([await mode('run.sh'), await mode('.env')]).toEqual(['755', '600']);
		await undoSessionRestore(chat);
		expect([await read('run.sh'), await read('.env')]).toEqual([null, null]);
	});

	it.skipIf(process.platform === 'win32')('takes permissions back that came with new content', async () => {
		const chat = newChat();
		const message = await turn(chat, async () => { await write('a.ts', '#!/bin/sh\n'); await fs.chmod(at('a.ts'), 0o755); });
		await undo(chat, message);
		expect([await read('a.ts'), await mode('a.ts')]).toEqual(['a1\n', '644']);
		await undoSessionRestore(chat);
		expect([await read('a.ts'), await mode('a.ts')]).toEqual(['#!/bin/sh\n', '755']);
	});

	it.skipIf(process.platform === 'win32')('brings a deleted link back as a link, broken or not', async () => {
		await fs.symlink('a.ts', at('link.ts'));
		await fs.symlink('nowhere', at('broken'));
		await commit();
		const chat = newChat();
		const message = await turn(chat, async () => { await fs.rm(at('link.ts')); await fs.rm(at('broken')); });
		await undo(chat, message);
		expect([await fs.readlink(at('link.ts')), await fs.readlink(at('broken'))]).toEqual(['a.ts', 'nowhere']);
	});

	it.skipIf(process.platform === 'win32')('never writes through a link to a file outside the project', async () => {
		const outside = `${root}-outside.txt`;
		await fs.writeFile(outside, 'not ours');
		try {
			const chat = newChat();
			const message = await turn(chat, async () => { await fs.rm(at('a.ts')); await fs.symlink(outside, at('a.ts')); });
			await undo(chat, message);
			expect((await fs.lstat(at('a.ts'))).isSymbolicLink()).toBe(false);
			expect(await read('a.ts')).toBe('a1\n');
			expect(await fs.readFile(outside, 'utf8')).toBe('not ours');
		} finally {
			await fs.rm(outside, { force: true });
		}
	});

	it.skipIf(process.platform === 'win32')('knows a committed link', async () => {
		const chat = newChat();
		const message = await turn(chat, () => fs.symlink('a.ts', at('link.ts')));
		await commit();
		expect(await listed(chat, message)).toEqual(['link.ts committed']);
	});

	it.skipIf(process.platform !== 'darwin')('keeps a folder that was there empty, not one the AI made', async () => {
		await fs.mkdir(at('uploads'));
		await apart();
		const chat = newChat();
		const message = await turn(chat, async () => { await write('uploads/x.png', 'x'); await write('made/y.ts', 'y'); });
		await undo(chat, message);
		expect((await fs.readdir(root)).filter((name) => ['uploads', 'made'].includes(name))).toEqual(['uploads']);
	});
});

describe('what checkpoints cover', () => {
	const uncovered = async (chat: string, message: string) =>
		(await previewSessionRestore(chat, before(message))).uncovered.map((file) => `${file.path} ${file.change}`);

	it('brings back a file of 6 MB', async () => {
		await write('data.csv', Buffer.alloc(6_000_000, 65));
		const chat = newChat();
		const message = await turn(chat, () => fs.rm(at('data.csv')));
		await undo(chat, message);
		expect((await fs.stat(at('data.csv'))).size).toBe(6_000_000);
	});

	it('names what it can not bring back', async () => {
		await write('.gitignore', '*.db\n*.log\n');
		await commit();
		await write('dev.db', 'data');
		await write('other.db', 'data');
		await write('server.log', 'log');
		await fs.writeFile(at('video.mp4'), '');
		await fs.truncate(at('video.mp4'), 51 * 1024 * 1024);
		const chat = newChat();
		const message = await turn(chat, async () => {
			await fs.rm(at('dev.db'));
			await write('other.db', 'written by a server');
			await fs.rm(at('server.log'));
			await fs.rm(at('video.mp4'));
			await fs.writeFile(at('new.mp4'), '');
			await fs.truncate(at('new.mp4'), 51 * 1024 * 1024);
			await fs.truncate(at('b.ts'), 51 * 1024 * 1024);
		});
		expect(await uncovered(chat, message)).toEqual(['b.ts edited', 'dev.db deleted', 'new.mp4 added', 'video.mp4 deleted']);
	});

	it('keeps small build/ and vendor/ folders of a project without git', async () => {
		await fs.rm(at('.git'), { recursive: true });
		await write('build/webpack.js', 'v1');
		await write('vendor/lib.php', 'v1');
		const chat = newChat();
		const message = await turn(chat, async () => { await write('build/webpack.js', 'v2'); await write('vendor/lib.php', 'v2'); });
		expect(await listed(chat, message)).toEqual(['build/webpack.js ready', 'vendor/lib.php ready']);
	});

	it('ticks a deleted file whose last version was never committed', async () => {
		await write('b.ts', 'hours of work\n');
		const chat = newChat();
		const first = await turn(chat, () => write('c.ts', 'c'));
		await fs.rm(at('a.ts'));
		await fs.rm(at('b.ts'));
		const { deleted } = await previewSessionRestore(chat, first, true);
		expect(deleted.map((file) => [file.path, file.checked])).toEqual([['a.ts', false], ['b.ts', true]]);
	});
});

describe('after a restart', () => {
	it('can still take an undo back', async () => {
		const chat = newChat();
		const message = await turn(chat, () => write('a.ts', 'ai\n'));
		await restoreSessionTo(chat, before(message), undefined, 'undo');
		snapshotService.clearSessionBaseline(chat);
		expect(pendingSessionUndo(chat)?.kind).toBe('undo');
		await undoSessionRestore(chat);
		expect(await read('a.ts')).toBe('ai\n');
		expect(pendingSessionUndo(chat)).toBeNull();
	});

	it('no longer offers it once the chat went on', async () => {
		const chat = newChat();
		const message = await turn(chat, () => write('a.ts', 'ai\n'));
		await undo(chat, message);
		await turn(chat, () => write('b.ts', 'ai\n'));
		expect(pendingSessionUndo(chat)).toBeNull();
	});

	it('protects what an undo and a worktree still need from the cleanup', async () => {
		const chat = newChat();
		const message = await turn(chat, () => write('a.ts', `only in the undo ${root}`));
		const hash = recorded(message)['a.ts'].newHash;
		await undo(chat, message);
		snapshotQueries.deleteBySessionId(chat);
		snapshotService.clearSessionBaseline(chat);
		expect(snapshotQueries.getAllReferencedBlobHashes().has(hash)).toBe(true);

		const base = await blobStore.storeBlob(Buffer.from(`worktree base ${root}`));
		const id = crypto.randomUUID();
		const now = new Date().toISOString();
		getDatabase().prepare(`
			INSERT INTO worktrees (id, project_id, name, slug, path, status, clone_mode, base_tree, created_at)
			VALUES (?, ?, 'w', ?, '/nowhere', 'active', 'copy', ?, ?)
		`).run(id, projectId, id, JSON.stringify({ 'a.ts': base }), now);
		expect(snapshotQueries.getAllReferencedBlobHashes().has(base)).toBe(true);
		getDatabase().prepare('DELETE FROM worktrees WHERE id = ?').run(id);
		await blobStore.deleteBlobs([base]);
	});
});

describe('a turn that does not end normally', () => {
	it('is recorded before an undo right after Stop', async () => {
		const chat = newChat();
		const message = await begin(chat);
		await tool(chat, () => write('a.ts', 'half\n'));
		const undone = undo(chat, message);
		await tick(150);
		await finish(chat, message);
		sessionQueries.updateHead(chat, message);
		await undone;
		expect(await read('a.ts')).toBe('a1\n');
	});

	/** What a killed server leaves: the row and the saved tree, nothing in memory. */
	function crash(chat: string): void {
		snapshotService.clearSessionBaseline(chat);
	}

	it('is recorded by the next start, for the message it answered', async () => {
		const chat = newChat();
		const message = await begin(chat);
		await tool(chat, async () => { await write('a.ts', 'ai\n'); await write('new.ts', 'ai'); });
		crash(chat);
		await snapshotService.recoverInterruptedTurns();
		expect(Object.keys(recorded(message)).sort()).toEqual(['a.ts', 'new.ts']);
		expect(await listed(chat, message)).toEqual(['a.ts ready', 'new.ts ready']);
		await undo(chat, message);
		expect([await read('a.ts'), await read('new.ts')]).toEqual(['a1\n', null]);
	});

	it('asks about what changed after the AI was last seen working', async () => {
		const chat = newChat();
		const message = await begin(chat);
		await tool(chat, () => write('a.ts', 'ai\n'));
		crash(chat);
		await apart();
		await write('b.ts', 'mine\n');
		await snapshotService.recoverInterruptedTurns();
		expect(await listed(chat, message)).toEqual(['a.ts ready', 'b.ts unsure']);
	});

	it('is recorded by the next turn when nothing did before', async () => {
		const chat = newChat();
		const first = await begin(chat);
		await tool(chat, () => write('a.ts', 'ai\n'));
		crash(chat);
		await apart();
		const second = await turn(chat, () => write('b.ts', 'ai\n'));
		expect(Object.keys(recorded(first))).toEqual(['a.ts']);
		expect(Object.keys(recorded(second))).toEqual(['b.ts']);
	});

	it('is recorded when its files could not be listed at the end', async () => {
		const chat = newChat();
		const message = await begin(chat);
		await tool(chat, () => write('a.ts', 'ai\n'));
		await fs.rename(at('.git/index'), at('.git/index.away'));
		await fs.writeFile(at('.git/index'), 'broken');
		await expect(finish(chat, message)).rejects.toThrow();
		await fs.rename(at('.git/index.away'), at('.git/index'));
		expect(await listed(chat, message)).toEqual(['a.ts ready']);
	});

	it('is recorded when its files could not be listed at the start for a moment', async () => {
		const chat = newChat();
		const message = await say(chat, 'user', text('go'));
		await fs.rename(at('.git/index'), at('.git/index.away'));
		await fs.writeFile(at('.git/index'), 'broken');
		const starting = snapshotService.beginTurn(root, projectId, chat);
		await tick(150);
		await fs.rename(at('.git/index.away'), at('.git/index'));
		await starting;
		await tool(chat, () => write('a.ts', 'ai\n'));
		await finish(chat, message);
		expect(Object.keys(recorded(message))).toEqual(['a.ts']);
	});
});

describe('undoing one file', () => {
	/** What the chat's list of changes shows: each file once, without the undone ones. */
	const standing = (chat: string, messages: string[]) => {
		const undos = snapshotService.fileUndosByMessage(chat);
		return [...netChangeRuns(withoutUndoneFiles(messages.map(recorded), messages.map((id) => undos.get(id)))).keys()].sort();
	};

	it('goes back to before the chat, leaves the other files, and can be taken back', async () => {
		await write('a.ts', 'mine');
		await write('b.ts', 'mine');
		const chat = newChat();
		const one = await turn(chat, async () => { await write('a.ts', 'ai 1'); await write('b.ts', 'ai'); });
		const two = await turn(chat, () => write('a.ts', 'ai 2'));

		expect(await undoSessionFiles(chat, ['a.ts'], false)).toEqual({ done: true });
		expect([await read('a.ts'), await read('b.ts')]).toEqual(['mine', 'ai']);
		expect(standing(chat, [one, two])).toEqual(['b.ts']);

		expect(await redoSessionFiles(chat, ['a.ts'])).toEqual({ kept: [] });
		expect(await read('a.ts')).toBe('ai 2');
		expect(standing(chat, [one, two])).toEqual(['a.ts', 'b.ts']);
	});

	it('removes a file the chat created, and brings back one it deleted', async () => {
		await write('old.ts', 'mine');
		const chat = newChat();
		await turn(chat, async () => { await write('deep/new.ts', 'ai'); await fs.rm(at('old.ts')); });

		await undoSessionFiles(chat, ['deep/new.ts'], false);
		await undoSessionFiles(chat, ['old.ts'], false);
		expect(await read('deep/new.ts')).toBeNull();
		expect(await read('old.ts')).toBe('mine');
	});

	it('undoes both ends of a move', async () => {
		await write('from.ts', 'the same content here');
		const chat = newChat();
		await turn(chat, () => fs.rename(at('from.ts'), at('to.ts')));
		await undoSessionFiles(chat, ['to.ts', 'from.ts'], false);
		expect([await read('from.ts'), await read('to.ts')]).toEqual(['the same content here', null]);
	});

	it('asks before touching a file the user edited since', async () => {
		await write('a.ts', 'mine');
		const chat = newChat();
		const one = await turn(chat, () => write('a.ts', 'ai'));
		await apart();
		await write('a.ts', 'ai and me');

		expect(await undoSessionFiles(chat, ['a.ts'], false)).toEqual({ done: false, reason: 'changed' });
		expect(await read('a.ts')).toBe('ai and me');
		expect(await undoSessionFiles(chat, ['a.ts'], true)).toEqual({ done: true });
		expect(await read('a.ts')).toBe('mine');
		expect(standing(chat, [one])).toEqual([]);

		await redoSessionFiles(chat, ['a.ts']);
		expect(await read('a.ts')).toBe('ai and me');
	});

	it('asks before undoing committed work', async () => {
		await write('a.ts', 'mine');
		await git('init', '-q');
		await commit();
		const chat = newChat();
		await turn(chat, () => write('a.ts', 'ai'));
		await commit('ai work');
		expect(await undoSessionFiles(chat, ['a.ts'], false)).toEqual({ done: false, reason: 'committed' });
		expect(await read('a.ts')).toBe('ai');
	});

	it('does not put new content over what came after the undo', async () => {
		await write('a.ts', 'mine');
		const chat = newChat();
		await turn(chat, () => write('a.ts', 'ai'));
		await undoSessionFiles(chat, ['a.ts'], false);
		await write('a.ts', 'my new work');
		expect(await redoSessionFiles(chat, ['a.ts'])).toEqual({ kept: ['a.ts'] });
		expect(await read('a.ts')).toBe('my new work');
	});

	it('counts what the AI does to the file afterwards, and undoes that too', async () => {
		await write('a.ts', 'mine');
		const chat = newChat();
		const one = await turn(chat, () => write('a.ts', 'ai 1'));
		await undoSessionFiles(chat, ['a.ts'], false);
		const two = await turn(chat, () => write('a.ts', 'ai 2'));

		expect(standing(chat, [one, two])).toEqual(['a.ts']);
		expect(await undoSessionFiles(chat, ['a.ts'], false)).toEqual({ done: true });
		expect(await read('a.ts')).toBe('mine');
		expect(standing(chat, [one, two])).toEqual([]);
	});

	it('undoing messages later does not bring an undone change back', async () => {
		await write('a.ts', 'mine');
		const chat = newChat();
		await turn(chat, () => write('a.ts', 'ai 1'));
		const two = await turn(chat, async () => { await write('a.ts', 'ai 2'); await write('new.ts', 'ai'); });
		await undoSessionFiles(chat, ['a.ts'], false);

		await undo(chat, two);
		expect([await read('a.ts'), await read('new.ts')]).toEqual(['mine', null]);
	});

	it('undoes a message whole when it built on an undone file', async () => {
		await write('a.ts', 'mine');
		const chat = newChat();
		const one = await turn(chat, () => write('a.ts', 'ai 1'));
		await undoSessionFiles(chat, ['a.ts'], false);
		await turn(chat, () => write('a.ts', 'ai 2'));
		expect(await listed(chat, one)).toEqual(['a.ts ready']);
		await undo(chat, one);
		expect(await read('a.ts')).toBe('mine');
	});
});
