/**
 * What a turn's snapshot is allowed to claim.
 *
 * A snapshot is a disk diff, and a disk diff sees every writer. Each case here
 * is a writer that used to land in the turn: the user's edit while the chat
 * sat idle, a `git merge` while the model worked (one real turn recorded 50
 * merged files as its own), another chat in the same folder, and the scan
 * itself failing to read a file and calling that a deletion. The other half
 * of each case is the edit that must survive — the turn's own write, and an
 * agent that commits its work.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'bun:test';
import { mkdtemp, rm, writeFile, readFile, chmod, mkdir, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { initializeDatabase, closeDatabase, getDatabase } from '../database/index';
import { projectQueries, sessionQueries, messageQueries } from '../database/queries';
import { execGit } from '../git/git-executor';
import { blobStore } from './blob-store';
import { snapshotService, type RestoreTarget } from './snapshot-service';
import type { SessionScopedChanges } from '$shared/types/database/schema';
import type { UnifiedMessage } from '$shared/types/unified';

let root: string;
let projectId: string;

async function git(...args: string[]): Promise<string> {
	const result = await execGit(args, root);
	if (result.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
	return result.stdout;
}

async function write(file: string, content: string): Promise<void> {
	await mkdir(path.dirname(path.join(root, file)), { recursive: true });
	await writeFile(path.join(root, file), content);
}

function newSession(): string {
	return sessionQueries.create({
		project_id: projectId,
		title: 'snapshot test',
		started_at: new Date().toISOString()
	} as Parameters<typeof sessionQueries.create>[0]).id;
}

function userMessage(sessionId: string): string {
	return messageQueries.create({
		session_id: sessionId,
		message: { type: 'user', content: [{ type: 'text', text: 'do it' }] } as unknown as UnifiedMessage
	}).id;
}

/**
 * Run `work` as one tool call of a session's turn: the call, whatever the
 * tool does, then its result — what the stream would feed the service.
 */
async function asTool(sessionId: string, id: string, work: () => Promise<void>): Promise<void> {
	snapshotService.observeEngineOutput(sessionId, { type: 'stream_event' });
	snapshotService.observeEngineOutput(sessionId, {
		type: 'assistant',
		content: [{ type: 'tool_use', id, name: 'Bash', input: { command: 'anything' } }]
	});
	await work();
	snapshotService.observeEngineOutput(sessionId, {
		type: 'user',
		content: [{ type: 'tool_result', toolUseId: id, content: '', isError: false }]
	});
}

/** Longer than the window slack, so two tool calls cannot overlap. */
const apart = () => new Promise((resolve) => setTimeout(resolve, 1500));

async function capture(sessionId: string): Promise<SessionScopedChanges> {
	const snapshot = await snapshotService.captureSnapshot(root, projectId, sessionId, userMessage(sessionId));
	const raw = snapshot.session_changes as unknown;
	return typeof raw === 'string' && raw ? JSON.parse(raw) as SessionScopedChanges : {};
}

/** Two writes in the same millisecond share an mtime, which the hash cache keys on. */
const tick = () => new Promise((resolve) => setTimeout(resolve, 15));

beforeAll(async () => {
	await initializeDatabase();
});

afterAll(() => {
	closeDatabase();
});

beforeEach(async () => {
	root = await mkdtemp(path.join(tmpdir(), 'clopen-snapshot-'));
	await git('init', '-b', 'main', '.');
	await git('config', 'user.email', 'test@example.com');
	await git('config', 'user.name', 'Test');
	await git('config', 'commit.gpgsign', 'false');
	await write('a.ts', 'a\n');
	await write('b.ts', 'b\n');
	await git('add', '.');
	await git('commit', '-m', 'init');

	projectId = projectQueries.create({
		name: 'snapshot-test',
		path: root,
		created_at: new Date().toISOString(),
		last_opened_at: new Date().toISOString()
	}).id;
});

afterEach(async () => {
	const db = getDatabase();
	const sessions = `SELECT id FROM chat_sessions WHERE project_id = ?`;
	db.prepare(`DELETE FROM message_snapshots WHERE project_id = ?`).run(projectId);
	db.prepare(`DELETE FROM session_outside_changes WHERE session_id IN (${sessions})`).run(projectId);
	db.prepare(`DELETE FROM session_file_trees WHERE session_id IN (${sessions})`).run(projectId);
	db.prepare(`DELETE FROM messages WHERE session_id IN (${sessions})`).run(projectId);
	db.prepare(`DELETE FROM chat_sessions WHERE project_id = ?`).run(projectId);
	projectQueries.deleteProject(projectId);
	await chmod(path.join(root, 'b.ts'), 0o644).catch(() => {});
	await rm(root, { recursive: true, force: true });
});

describe('turn baseline', () => {
	it('does not charge an idle-time edit to the next turn', async () => {
		const session = newSession();
		await snapshotService.beginTurn(root, projectId, session);
		await capture(session);

		await tick();
		await write('b.ts', 'edited by the user between turns\n');

		await snapshotService.beginTurn(root, projectId, session);
		await tick();
		await write('a.ts', 'a\nfrom the turn\n');
		const changes = await capture(session);

		expect(Object.keys(changes)).toEqual(['a.ts']);
	});
});

describe('git during a turn', () => {
	async function prepareBranch(): Promise<void> {
		await git('checkout', '-b', 'feature');
		await write('merged-1.ts', 'one\n');
		await write('merged-2.ts', 'two\n');
		await write('b.ts', 'b\nfrom feature\n');
		await git('add', '.');
		await git('commit', '-m', 'feature work');
		await git('checkout', 'main');
		await tick();
	}

	it('leaves out what a merge brought in, and keeps the turn\'s own edit', async () => {
		await prepareBranch();
		const session = newSession();
		await snapshotService.beginTurn(root, projectId, session);

		await tick();
		await write('a.ts', 'a\nfrom the turn\n');
		await git('merge', '--ff-only', 'feature');
		const changes = await capture(session);

		expect(Object.keys(changes)).toEqual(['a.ts']);
	});

	it('keeps only the turn\'s part of a file it edited on top of the merge', async () => {
		await prepareBranch();
		const session = newSession();
		await snapshotService.beginTurn(root, projectId, session);

		await git('merge', '--ff-only', 'feature');
		await tick();
		await write('b.ts', 'b\nfrom feature\nfrom the turn\n');
		const changes = await capture(session);

		expect(Object.keys(changes)).toEqual(['b.ts']);
		const before = (await blobStore.readBlob(changes['b.ts'].oldHash)).toString('utf8');
		expect(before).toBe('b\nfrom feature\n');
	});

	it('keeps work the agent committed during the turn', async () => {
		const session = newSession();
		await snapshotService.beginTurn(root, projectId, session);

		await tick();
		await write('a.ts', 'a\ncommitted by the agent\n');
		await git('commit', '-am', 'agent work');
		const changes = await capture(session);

		expect(Object.keys(changes)).toEqual(['a.ts']);
	});
});

describe('scan failures', () => {
	it('does not record an unreadable file as deleted', async () => {
		const session = newSession();
		await snapshotService.beginTurn(root, projectId, session);

		await tick();
		await write('a.ts', 'a\nfrom the turn\n');
		await write('b.ts', 'b\nchanged, then unreadable\n');
		await chmod(path.join(root, 'b.ts'), 0o000);
		const changes = await capture(session);

		expect(changes['b.ts']).toBeUndefined();
		expect(Object.keys(changes)).toEqual(['a.ts']);
	});

	it('does not record a file that grew past the size cap as deleted', async () => {
		const session = newSession();
		await snapshotService.beginTurn(root, projectId, session);

		await tick();
		await write('a.ts', 'a\nfrom the turn\n');
		await write('b.ts', 'x'.repeat(5 * 1024 * 1024 + 1));
		const changes = await capture(session);

		expect(Object.keys(changes)).toEqual(['a.ts']);
	});

	it('reads files with non-ASCII names', async () => {
		await write('café.ts', 'v1\n');
		await git('add', '.');
		await git('commit', '-m', 'unicode');

		const session = newSession();
		await snapshotService.beginTurn(root, projectId, session);
		await tick();
		await write('café.ts', 'v2\n');
		const changes = await capture(session);

		expect(Object.keys(changes)).toEqual(['café.ts']);
	});
});

describe('two chats in one folder', () => {
	it('hands each write to the chat whose tool was running, shell commands included', async () => {
		await write('sub/c.ts', 'c\n');
		await git('add', '.');
		await git('commit', '-m', 'sub');

		const mine = newSession();
		const theirs = newSession();
		await snapshotService.beginTurn(root, projectId, mine);
		await snapshotService.beginTurn(root, projectId, theirs);

		await asTool(mine, 'm1', () => write('a.ts', 'a\nmine, via a shell command\n'));
		await apart();
		await asTool(theirs, 't1', async () => {
			await write('b.ts', 'b\ntheirs\n');
			await rm(path.join(root, 'sub/c.ts'));
		});

		expect(Object.keys(await capture(mine))).toEqual(['a.ts']);
		expect(Object.keys(await capture(theirs)).sort()).toEqual(['b.ts', 'sub/c.ts']);
	});

	it('does not count a change twice when no tool of either chat was running', async () => {
		const first = newSession();
		const second = newSession();
		await snapshotService.beginTurn(root, projectId, first);
		await snapshotService.beginTurn(root, projectId, second);

		await tick();
		await write('a.ts', 'a\nwritten by a formatter\n');

		expect(Object.keys(await capture(first))).toEqual(['a.ts']);
		expect(await capture(second)).toEqual({});
		expect(await readFile(path.join(root, 'a.ts'), 'utf8')).toBe('a\nwritten by a formatter\n');
	});
});

describe('files git ignores', () => {
	beforeEach(async () => {
		await write('.gitignore', '.env\n*.log\nnode_modules/\n');
		await git('add', '.gitignore');
		await git('commit', '-m', 'ignore');
	});

	it('brings back a deleted .env on restore', async () => {
		await write('.env', 'API_KEY=secret\n');
		const session = newSession();
		await snapshotService.beginTurn(root, projectId, session);

		await tick();
		await rm(path.join(root, '.env'));
		const changes = await capture(session);
		expect(Object.keys(changes)).toEqual(['.env']);

		await snapshotService.restoreSessionScoped(root, session, { checkpointId: null, time: '', headTime: '' });
		expect(await readFile(path.join(root, '.env'), 'utf8')).toBe('API_KEY=secret\n');
	});

	it('leaves out logs and dependencies a turn writes', async () => {
		const session = newSession();
		await snapshotService.beginTurn(root, projectId, session);

		await tick();
		await write('server.log', 'started\n');
		await write('node_modules/pkg/index.js', 'x\n');
		await write('a.ts', 'a\nfrom the turn\n');

		expect(Object.keys(await capture(session))).toEqual(['a.ts']);
	});

	it('does not record a file .clopenignore starts leaving out as deleted', async () => {
		await write('.env', 'API_KEY=secret\n');
		const session = newSession();
		await snapshotService.beginTurn(root, projectId, session);

		await tick();
		await write('.clopenignore', '.env\n');
		await write('a.ts', 'a\nfrom the turn\n');
		const changes = await capture(session);

		expect(Object.keys(changes).sort()).toEqual(['.clopenignore', 'a.ts']);
	});
});

describe('restoring what changed outside the chat', () => {
	const exists = (file: string) => access(path.join(root, file)).then(() => true, () => false);

	/** One turn: its work, then the capture. Returns its checkpoint and when it ended. */
	async function turn(session: string, work: () => Promise<void> = async () => {}): Promise<{ id: string; end: string }> {
		const id = userMessage(session);
		await snapshotService.beginTurn(root, projectId, session);
		await tick();
		await work();
		const end = new Date().toISOString();
		await snapshotService.captureSnapshot(root, projectId, session, id);
		await tick();
		return { id, end };
	}

	/** Going back to the end of `point` from the end of `head`. */
	const to = (point: { id: string; end: string }, head: { end: string }): RestoreTarget =>
		({ checkpointId: point.id, time: point.end, headTime: head.end });

	beforeEach(async () => {
		await write('.gitignore', '.env\n');
		await git('add', '.gitignore');
		await git('commit', '-m', 'ignore');
		await write('.env', 'API_KEY=secret\n');
	});

	it('brings back a .env deleted between turns, by default', async () => {
		const session = newSession();
		const first = await turn(session);
		await rm(path.join(root, '.env'));
		const second = await turn(session);

		const preview = await snapshotService.previewRestore(root, session, to(first, second));
		expect(preview.items.map((item) => [item.path, item.group, item.checked])).toEqual([['.env', 'deleted', true]]);

		const { outcome } = await snapshotService.restoreSessionScoped(root, session, to(first, second));
		expect(outcome.broughtBack).toBe(1);
		expect(await readFile(path.join(root, '.env'), 'utf8')).toBe('API_KEY=secret\n');
	});

	it('notices a deletion made after the last turn, with no turn since', async () => {
		const session = newSession();
		const first = await turn(session);
		await rm(path.join(root, '.env'));

		const preview = await snapshotService.previewRestore(root, session, to(first, first));
		expect(preview.items.map((item) => item.path)).toEqual(['.env']);
	});

	it('keeps a file deleted on purpose when it is unticked', async () => {
		const session = newSession();
		const first = await turn(session);
		await rm(path.join(root, '.env'));
		const second = await turn(session);

		await snapshotService.restoreSessionScoped(root, session, to(first, second), { paths: [] });
		expect(await exists('.env')).toBe(false);
	});

	it('removes a file the user added only when ticked, with the folder it leaves empty', async () => {
		const session = newSession();
		const first = await turn(session);
		await write('drafts/new.md', 'mine\n');
		const second = await turn(session);

		const preview = await snapshotService.previewRestore(root, session, to(first, second));
		expect(preview.items.map((item) => [item.path, item.group, item.checked])).toEqual([['drafts/new.md', 'added', false]]);

		await snapshotService.restoreSessionScoped(root, session, to(first, second));
		expect(await exists('drafts/new.md')).toBe(true);

		await snapshotService.restoreSessionScoped(root, session, to(first, second), { paths: ['drafts/new.md'] });
		expect(await exists('drafts')).toBe(false);
	});

	it('leaves out what a branch switch changed', async () => {
		await git('checkout', '-b', 'feature');
		await write('feature-only.ts', 'f\n');
		await git('add', '.');
		await git('commit', '-m', 'feature');

		const session = newSession();
		const first = await turn(session);
		await git('checkout', 'main');
		const second = await turn(session);

		const preview = await snapshotService.previewRestore(root, session, to(first, second));
		expect(preview.items).toEqual([]);
	});

	it('still knows after a restart', async () => {
		const session = newSession();
		const first = await turn(session);
		await rm(path.join(root, '.env'));
		snapshotService.clearSessionBaseline(session);

		const preview = await snapshotService.previewRestore(root, session, to(first, first));
		expect(preview.items.map((item) => item.path)).toEqual(['.env']);
	});

	it('undoes the AI\'s change silently and keeps the user\'s edit unless asked', async () => {
		const session = newSession();
		const first = await turn(session);
		const second = await turn(session, () => write('a.ts', 'a\nfrom the AI\n'));
		await write('b.ts', 'b\nby hand\n');

		const preview = await snapshotService.previewRestore(root, session, to(first, second));
		expect(preview.items.map((item) => [item.path, item.group])).toEqual([['b.ts', 'edited']]);

		await snapshotService.restoreSessionScoped(root, session, to(first, second));
		expect(await readFile(path.join(root, 'a.ts'), 'utf8')).toBe('a\n');
		expect(await readFile(path.join(root, 'b.ts'), 'utf8')).toBe('b\nby hand\n');
	});

	it('puts every file back on undo', async () => {
		const session = newSession();
		const first = await turn(session);
		const second = await turn(session, () => write('a.ts', 'a\nfrom the AI\n'));
		await rm(path.join(root, '.env'));
		await write('new.md', 'mine\n');

		const { previous } = await snapshotService.restoreSessionScoped(root, session, to(first, second), { paths: ['.env', 'new.md'] });
		expect(await exists('new.md')).toBe(false);
		expect(await exists('.env')).toBe(true);

		await snapshotService.undoRestoreFiles(root, session, { previousHead: null, files: previous });
		expect(await readFile(path.join(root, 'a.ts'), 'utf8')).toBe('a\nfrom the AI\n');
		expect(await readFile(path.join(root, 'new.md'), 'utf8')).toBe('mine\n');
		expect(await exists('.env')).toBe(false);
	});
});
