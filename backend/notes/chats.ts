/**
 * Which chats a note or a task was sent to, and what sending one does.
 *
 * A mention carries the note's id in its snapshot (`ContextSource.noteId`), so
 * the moment a message is saved the server knows which notes went out with it —
 * from a menu, from `@`, from a queue or another device alike. Until then
 * nothing has happened: a task waiting in a message box has not been started.
 *
 * Sending is a fact, so it may move a task: the column says where to
 * (`sent_to`). A chat falling silent is not. It may have finished the task,
 * asked something back or done a part of it, and another chat may be on the
 * same task, so the end of a turn only shows on the task and moves nothing.
 */

import type { NoteChat, NoteWithImages } from '$shared/types/database/schema';
import type { UnifiedMessage } from '$shared/types/unified';
import type { ContextSource } from '$shared/types/mentions';
import { isWaitingForInteractiveInput } from '$shared/utils/interactive-input';
import { debug } from '$shared/utils/logger';
import { streamManager } from '../chat/stream-manager';
import { noteChatQueries, noteCollectionQueries, noteColumnQueries, noteQueries, type NotePlace } from '../database/queries/note-queries';
import { canAccessCollection } from './access';

let announce: (places: NotePlace[]) => void = () => {};

/** Who to tell when notes changed because of a chat; set by the notes router. */
export function onNoteChatsChanged(listener: (places: NotePlace[]) => void): void {
	announce = listener;
}

/** The notes a message carries; one is only a reference when every mention of it says so. */
export function notesInMessage(content: unknown): Map<string, { referenceOnly: boolean }> {
	const notes = new Map<string, { referenceOnly: boolean }>();
	if (!Array.isArray(content)) return notes;
	for (const block of content) {
		const source = (block as { source?: ContextSource } | null)?.source;
		if (source?.kind !== 'note' || !source.noteId) continue;
		const referenceOnly = source.referenceOnly === true && (notes.get(source.noteId)?.referenceOnly ?? true);
		notes.set(source.noteId, { referenceOnly });
	}
	return notes;
}

/** The column sending this note to a chat puts it in; null when it stays where it is. */
export function sendTarget(noteId: string): { id: string; name: string } | null {
	const note = noteQueries.getRawById(noteId);
	if (!note?.column_id) return null;
	const column = noteColumnQueries.getById(note.column_id);
	const target = column?.sent_to ? noteColumnQueries.getById(column.sent_to) : null;
	return target && target.project_id === column!.project_id ? { id: target.id, name: target.name } : null;
}

/** A message went out: remember the chat on its notes, and move the tasks among them. */
export function noteMessageSent(chatSessionId: string, content: unknown): void {
	const places: NotePlace[] = [];
	for (const [noteId, { referenceOnly }] of notesInMessage(content)) {
		// Deleted since it was mentioned: the chat has its snapshot, there is nothing to mark.
		const collection = noteCollectionQueries.getForNote(noteId);
		if (!collection || !canAccessCollection(collection)) continue;
		noteChatQueries.sent(noteId, chatSessionId);
		const target = referenceOnly ? null : sendTarget(noteId);
		if (target) noteQueries.move({ ids: [noteId], columnId: target.id });
		places.push(collection);
	}
	if (places.length > 0) announce(places);
}

function announceChat(chatSessionId: string): void {
	const places = noteChatQueries.placesOf(chatSessionId);
	if (places.length > 0) announce(places);
}

/** What each chat is doing now, over how its last turn ended. */
export function withLiveChats(notes: NoteWithImages[]): NoteWithImages[] {
	const live = new Map<string, NoteChat['state'] | null>();
	const stateOf = (sessionId: string) => {
		let state = live.get(sessionId);
		if (state === undefined) {
			const stream = streamManager.getSessionStream(sessionId);
			state = stream?.status !== 'active' ? null : isWaiting(stream.messages) ? 'waiting' : 'working';
			live.set(sessionId, state);
		}
		return state;
	};
	return notes.map((note) =>
		note.chats.length === 0 ? note : { ...note, chats: note.chats.map((chat) => ({ ...chat, state: stateOf(chat.session_id) ?? chat.state })) }
	);
}

function isWaiting(events: unknown[]): boolean {
	const messages = events
		.map((event) => (event as { message?: UnifiedMessage }).message)
		.filter((message): message is UnifiedMessage => Boolean(message));
	return isWaitingForInteractiveInput(messages);
}

/** A task board out of date is a nuisance; a chat broken by it would be worse. */
function safely(what: string, run: () => void): void {
	try {
		run();
	} catch (error) {
		debug.error('notes', `${what} failed:`, error);
	}
}

streamManager.on('session:message-sent', ({ chatSessionId, content }: { chatSessionId: string; content: unknown }) => {
	safely('Marking notes sent to a chat', () => noteMessageSent(chatSessionId, content));
});

// Any later turn of the chat shows on the task too, not only the one it came with.
streamManager.on('session:turn-started', (chatSessionId: string) => {
	safely('Showing a chat at work on its notes', () => announceChat(chatSessionId));
});

streamManager.on('stream:lifecycle', ({ status, chatSessionId }: { status: 'completed' | 'error' | 'cancelled'; chatSessionId?: string }) => {
	if (!chatSessionId) return;
	safely('Marking the end of a turn on its notes', () => {
		noteChatQueries.ended(chatSessionId, status === 'completed' ? 'answered' : status === 'error' ? 'failed' : 'stopped');
		announceChat(chatSessionId);
	});
});

/** Chats with an open question, so its answer — any tool result — is noticed once. */
const asking = new Set<string>();

streamManager.on('stream:message', ({ event, chatSessionId }: { event: { data?: { message?: { content?: unknown } } }; chatSessionId?: string }) => {
	const content = event.data?.message?.content;
	if (!chatSessionId || !Array.isArray(content)) return;
	const asks = content.some((block) => block?.type === 'tool_use' && block.name === 'AskUserQuestion');
	const answers = asking.has(chatSessionId) && content.some((block) => block?.type === 'tool_result');
	if (!asks && !answers) return;
	if (asks) asking.add(chatSessionId);
	else asking.delete(chatSessionId);
	safely('Showing a question on its notes', () => announceChat(chatSessionId));
});

streamManager.on('session:cleanup', (chatSessionId: string) => {
	asking.delete(chatSessionId);
});
