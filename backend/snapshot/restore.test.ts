/**
 * Undoing a message rewinds to its parent, so the message and everything
 * after it are taken back: the first one down to an empty chat, and one sent
 * while the AI was working only from where it joined the turn.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'bun:test';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { initializeDatabase, closeDatabase, getDatabase } from '../database/index';
import { projectQueries, sessionQueries, messageQueries } from '../database/queries';
import { snapshotService } from './snapshot-service';
import { restoreSessionTo, undoSessionRestore } from './restore';
import { INITIAL_NODE_ID } from './helpers';
import type { UnifiedMessage } from '$shared/types/unified';

let root: string;
let projectId: string;
let sessionId: string;
let last: string | undefined;

const tick = () => new Promise((resolve) => setTimeout(resolve, 15));
const app = () => readFile(path.join(root, 'app.ts'), 'utf8');
const exists = (file: string) => access(path.join(root, file)).then(() => true, () => false);

async function say(type: 'user' | 'assistant', text: string): Promise<string> {
	await tick();
	last = messageQueries.create({
		session_id: sessionId,
		parent_message_id: last,
		message: { type, content: [{ type: 'text', text }], parent: { toolUseId: null } } as unknown as UnifiedMessage
	}).id;
	return last;
}

/** Work of the turn's agent, as one tool call. */
async function change(name: string): Promise<void> {
	await tick();
	snapshotService.observeEngineOutput(sessionId, { type: 'assistant', content: [{ type: 'tool_use', id: name }] });
	await writeFile(path.join(root, 'app.ts'), `after ${name}\n`);
	await writeFile(path.join(root, `${name}.ts`), `${name}\n`);
	snapshotService.observeEngineOutput(sessionId, { type: 'user', content: [{ type: 'tool_result', toolUseId: name }] });
	await tick();
}

/** What the Undo button does: rewind to the message's parent. */
function undo(messageId: string) {
	return restoreSessionTo(sessionId, messageQueries.getById(messageId)!.parent_message_id || INITIAL_NODE_ID);
}

beforeAll(async () => {
	await initializeDatabase();
});

afterAll(() => {
	closeDatabase();
});

beforeEach(async () => {
	root = await mkdtemp(path.join(tmpdir(), 'clopen-undo-'));
	await writeFile(path.join(root, 'app.ts'), 'base\n');
	const now = new Date().toISOString();
	projectId = projectQueries.create({ name: 'undo-test', path: root, created_at: now, last_opened_at: now }).id;
	sessionId = sessionQueries.create({
		project_id: projectId,
		title: 'undo test',
		started_at: now
	} as Parameters<typeof sessionQueries.create>[0]).id;
	last = undefined;
});

afterEach(async () => {
	const db = getDatabase();
	db.prepare(`DELETE FROM message_snapshots WHERE project_id = ?`).run(projectId);
	db.prepare(`DELETE FROM checkpoint_tree_state WHERE session_id = ?`).run(sessionId);
	db.prepare(`DELETE FROM session_outside_changes WHERE session_id = ?`).run(sessionId);
	db.prepare(`DELETE FROM session_file_trees WHERE session_id = ?`).run(sessionId);
	db.prepare(`DELETE FROM messages WHERE session_id = ?`).run(sessionId);
	db.prepare(`DELETE FROM chat_sessions WHERE id = ?`).run(sessionId);
	projectQueries.deleteProject(projectId);
	await rm(root, { recursive: true, force: true });
});

describe('undoing a message', () => {
	async function turn(name: string): Promise<{ id: string; end: string }> {
		const id = await say('user', name);
		await snapshotService.beginTurn(root, projectId, sessionId);
		await change(name);
		const end = await say('assistant', `did ${name}`);
		await snapshotService.captureSnapshot(root, projectId, sessionId, id);
		sessionQueries.updateHead(sessionId, end);
		return { id, end };
	}

	it('takes back the last message, and Redo returns it', async () => {
		const a = await turn('A');
		const b = await turn('B');

		await undo(b.id);
		expect(sessionQueries.getHead(sessionId)).toBe(a.end);
		expect(await app()).toBe('after A\n');
		expect(await exists('B.ts')).toBe(false);

		await undoSessionRestore(sessionId);
		expect(sessionQueries.getHead(sessionId)).toBe(b.end);
		expect(await app()).toBe('after B\n');
		expect(await exists('B.ts')).toBe(true);
	});

	it('takes back the first message, down to an empty chat', async () => {
		const a = await turn('A');
		await turn('B');

		await undo(a.id);
		expect(sessionQueries.getHead(sessionId)).toBeNull();
		expect(await app()).toBe('base\n');
		expect(await exists('A.ts')).toBe(false);
	});

	it('takes back a message sent mid-turn only from where it joined', async () => {
		const a = await say('user', 'A');
		await snapshotService.beginTurn(root, projectId, sessionId);
		await change('A');
		const beforeJoin = await say('assistant', 'working on A');
		await snapshotService.splitTurn(root, projectId, sessionId, a);
		const joined = await say('user', 'joined');
		await change('joined');
		const end = await say('assistant', 'did both');
		await snapshotService.captureSnapshot(root, projectId, sessionId, joined);
		sessionQueries.updateHead(sessionId, end);

		await undo(joined);
		expect(sessionQueries.getHead(sessionId)).toBe(beforeJoin);
		expect(await app()).toBe('after A\n');
		expect(await exists('A.ts')).toBe(true);
		expect(await exists('joined.ts')).toBe(false);
	});
});
