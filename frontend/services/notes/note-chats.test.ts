import { describe, expect, it, mock } from 'bun:test';
import type { NoteChat } from '$shared/types/database/schema';

mock.module('$frontend/services/navigation/session-deep-link', () => ({ openSession: async () => {} }));
mock.module('$frontend/stores/features/notes.svelte', () => ({ flushNoteSave: async () => {} }));
mock.module('$frontend/stores/ui/quick-panels.svelte', () => ({ closeNotesDialog: () => {} }));
const { chatSummary } = await import('./note-chats');

const chats = (...states: NoteChat['state'][]): NoteChat[] =>
	states.map((state, i) => ({ session_id: `${i}`, project_id: 'p', title: null, state, at: '' }));

describe('chatSummary', () => {
	it('says what matters most among several chats', () => {
		expect(chatSummary(chats('answered'))).toBe('1 chat · answered');
		expect(chatSummary(chats('working'))).toBe('1 chat · working');
		expect(chatSummary(chats('answered', 'working', 'failed'))).toBe('3 chats · 1 working');
		expect(chatSummary(chats('working', 'waiting'))).toBe('2 chats · needs your reply');
		expect(chatSummary([])).toBe('');
	});
});
