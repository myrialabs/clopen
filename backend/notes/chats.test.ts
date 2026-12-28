/**
 * Sending a task moves it by its column's rule, whichever chat it goes to; a
 * chat ending its turn must never move anything.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { randomUUID } from 'node:crypto';

import { closeDatabase, initializeDatabase } from '../database/index';
import { projectQueries, sessionQueries } from '../database/queries';
import { noteCollectionQueries, noteColumnQueries, noteQueries } from '../database/queries/note-queries';
import { streamManager } from '../chat/stream-manager';
import { noteMessageSent, notesInMessage, sendTarget } from './chats';
import { searchNotes } from './search';

let projectId: string;
let collectionId: string;
let columns: ReturnType<typeof noteColumnQueries.ensure>;

const mention = (noteId: string, referenceOnly = false) => ({
	type: 'file', source: { kind: 'note', label: 'x', capturedAt: '', noteId, ...(referenceOnly && { referenceOnly }) }
});
const chat = () => sessionQueries.create({ project_id: projectId, title: 'Chat', started_at: new Date().toISOString() } as never).id;
const task = (column = 0) => noteQueries.create({ collectionId, title: 'Fix login', columnId: columns[column].id });
const get = (id: string) => noteQueries.getById(id)!;
const ends = (chatSessionId: string, status: string) => streamManager.emit('stream:lifecycle', { status, streamId: 'none', chatSessionId });

beforeAll(async () => {
	await initializeDatabase();
});

function removeProject(): void {
	if (!projectId) return;
	sessionQueries.deleteAllByProjectId(projectId);
	projectQueries.deleteProject(projectId);
}

beforeEach(() => {
	removeProject();
	projectId = projectQueries.create({
		name: 'note-chats', path: `/tmp/note-chats-${randomUUID()}`, created_at: new Date().toISOString(), last_opened_at: new Date().toISOString()
	}).id;
	projectQueries.list(projectId);
	collectionId = noteCollectionQueries.create({ name: 'General', scope: 'project', projectId }).id;
	columns = noteColumnQueries.ensure({ scope: 'project', project_id: projectId });
});

afterAll(() => {
	removeProject();
	closeDatabase();
});

describe('sending a task to a chat', () => {
	it('moves it by its column’s rule and remembers the chat', () => {
		const { id } = task();
		expect(sendTarget(id)?.name).toBe('Doing');
		const session = chat();
		noteMessageSent(session, [{ type: 'text', text: 'go' }, mention(id)]);
		expect(get(id)).toMatchObject({ column_id: columns[1].id, status: 'doing', chats: [{ session_id: session, title: 'Chat' }] });
	});

	it('only remembers the chat when the task is just referred to', () => {
		const { id } = task();
		noteMessageSent(chat(), [mention(id, true)]);
		expect(get(id).column_id).toBe(columns[0].id);
		expect(get(id).chats).toHaveLength(1);
	});

	it('moves it once, however many chats get it', () => {
		const { id } = task();
		const [a, b] = [chat(), chat()];
		noteMessageSent(a, [mention(id)]);
		noteMessageSent(b, [mention(id)]);
		noteMessageSent(a, [mention(id)]);
		expect(get(id).column_id).toBe(columns[1].id);
		expect(get(id).chats.map((c) => c.session_id).sort()).toEqual([a, b].sort());
	});

	it('leaves finished tasks, plain notes and deleted ones alone', () => {
		const done = task(2);
		const plain = noteQueries.create({ collectionId, title: 'plain' });
		noteMessageSent(chat(), [mention(done.id), mention(plain.id), mention('gone')]);
		expect(get(done.id).column_id).toBe(columns[2].id);
		expect(get(plain.id)).toMatchObject({ column_id: null, status: null });
		expect(get(plain.id).chats).toHaveLength(1);
	});

	it('is worked on when one mention of it says so', () => {
		expect(notesInMessage([mention('n', true), mention('n')]).get('n')).toEqual({ referenceOnly: false });
		expect(notesInMessage([mention('n', true), mention('n', true)]).get('n')).toEqual({ referenceOnly: true });
		expect(notesInMessage('text').size).toBe(0);
	});
});

describe('a chat ending its turn', () => {
	it('shows on the task and moves nothing', () => {
		const { id } = task();
		const [a, b] = [chat(), chat()];
		noteMessageSent(a, [mention(id)]);
		noteMessageSent(b, [mention(id)]);
		ends(a, 'completed');
		ends(b, 'error');
		const states = Object.fromEntries(get(id).chats.map((c) => [c.session_id, c.state]));
		expect(states).toEqual({ [a]: 'answered', [b]: 'failed' });
		expect(get(id).column_id).toBe(columns[1].id);
	});

	it('is forgotten with the chat', () => {
		const { id } = task();
		const session = chat();
		noteMessageSent(session, [mention(id)]);
		sessionQueries.delete(session);
		expect(get(id).chats).toEqual([]);
	});
});

describe('column rules', () => {
	it('follow a deleted column to where its tasks went, never back to themselves', () => {
		noteColumnQueries.delete(columns[1].id, columns[2].id);
		expect(noteColumnQueries.getById(columns[0].id)?.sent_to).toBe(columns[2].id);

		const review = noteColumnQueries.create({ place: { scope: 'project', project_id: projectId }, name: 'Review', kind: 'review', color: 'pink' });
		noteColumnQueries.setRoutes(columns[0].id, { sentTo: review.id, nextTo: null });
		noteColumnQueries.delete(review.id, columns[0].id);
		expect(noteColumnQueries.getById(columns[0].id)?.sent_to).toBeNull();
	});
});

describe('searchNotes', () => {
	it('finds notes and tasks by title, and by first words when untitled', () => {
		const { id } = task();
		const untitled = noteQueries.create({ collectionId, content: '<div>zebra crossing</div>' });
		expect(searchNotes(projectId, 'login')).toContainEqual({ id, title: 'Fix login', scope: 'project', collection: 'General', column: 'To do' });
		expect(searchNotes(projectId, 'zebra')[0]).toMatchObject({ id: untitled.id, column: null });
	});
});
