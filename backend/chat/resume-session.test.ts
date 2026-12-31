import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'bun:test';
import { initializeDatabase, closeDatabase, getDatabase } from '../database/index';
import { projectQueries, sessionQueries, messageQueries } from '../database/queries';
import type { UnifiedMessage } from '$shared/types/unified';
import { resolveResumeSession } from './resume-session';

let projectId: string;
let office: string;
let medis: string;

function chat(title: string): string {
	return sessionQueries.create({
		project_id: projectId,
		title,
		started_at: new Date().toISOString()
	} as Parameters<typeof sessionQueries.create>[0]).id;
}

/** One exchange on `chatId` after `parent`; returns the reply's id. */
function exchange(chatId: string, sdkSession: string, parent?: string): string {
	const add = (type: 'user' | 'assistant', sessionId: string | null, after?: string) => messageQueries.create({
		session_id: chatId,
		parent_message_id: after,
		message: { type, sessionId, content: [{ type: 'text', text: type }], parent: { toolUseId: null } } as unknown as UnifiedMessage
	}).id;
	const reply = add('assistant', sdkSession, add('user', null, parent));
	sessionQueries.updateHead(chatId, reply);
	return reply;
}

beforeAll(async () => {
	await initializeDatabase();
});

afterAll(() => {
	closeDatabase();
});

beforeEach(() => {
	const now = new Date().toISOString();
	projectId = projectQueries.create({ name: 'resume-test', path: `/tmp/resume-test-${crypto.randomUUID()}`, created_at: now, last_opened_at: now }).id;
	office = chat('office');
	medis = chat('medis');
});

afterEach(() => {
	const db = getDatabase();
	for (const id of [office, medis]) {
		db.prepare(`DELETE FROM messages WHERE session_id = ?`).run(id);
		db.prepare(`DELETE FROM chat_sessions WHERE id = ?`).run(id);
	}
	projectQueries.deleteProject(projectId);
});

describe('resolveResumeSession', () => {
	it('never continues another chat\'s conversation', () => {
		exchange(office, 'sdk-office');
		expect(resolveResumeSession(medis, 'sdk-office')).toBeUndefined();
		exchange(medis, 'sdk-medis');
		expect(resolveResumeSession(medis, 'sdk-office')).toBe('sdk-medis');
	});

	it('continues the one the composer names when the branch has it', () => {
		const first = exchange(medis, 'sdk-1');
		exchange(medis, 'sdk-2', first);
		expect(resolveResumeSession(medis, 'sdk-1')).toBe('sdk-1');
		expect(resolveResumeSession(medis, 'sdk-2')).toBe('sdk-2');
		expect(resolveResumeSession(medis)).toBe('sdk-2');
	});

	it('leaves out a branch the chat went back from', () => {
		const first = exchange(medis, 'sdk-1');
		exchange(medis, 'sdk-undone', first);
		sessionQueries.updateHead(medis, first);
		expect(resolveResumeSession(medis, 'sdk-undone')).toBe('sdk-1');
	});
});
