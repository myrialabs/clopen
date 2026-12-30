/** How the chats a note was sent to are named, summed up and opened. */

import type { NoteChat } from '$shared/types/database/schema';
import type { IconName } from '$shared/types/ui/icons';
import { openSession } from '$frontend/services/navigation/session-deep-link';
import { flushNoteSave } from '$frontend/stores/features/notes.svelte';
import { closeNotesDialog } from '$frontend/stores/ui/quick-panels.svelte';

export const CHAT_STATES: Record<NoteChat['state'], { label: string; icon: IconName; tone: string }> = {
	working: { label: 'Working', icon: 'lucide:loader-circle', tone: 'text-blue-500 animate-spin' },
	waiting: { label: 'Waiting for your reply', icon: 'lucide:message-circle-question-mark', tone: 'text-amber-500' },
	answered: { label: 'Answered', icon: 'lucide:message-circle', tone: 'text-emerald-500' },
	failed: { label: 'Failed', icon: 'lucide:circle-alert', tone: 'text-red-500' },
	stopped: { label: 'Stopped', icon: 'lucide:circle-stop', tone: 'text-slate-400' }
};

export function chatTitle(chat: NoteChat): string {
	return chat.title?.trim() || 'Untitled chat';
}

/** The state worth showing for all of them: a question to the user, then work going on, then the latest. */
export function leadingState(chats: NoteChat[]): NoteChat['state'] | null {
	for (const state of ['waiting', 'working'] as const) {
		if (chats.some((chat) => chat.state === state)) return state;
	}
	return chats[0]?.state ?? null;
}

/** "3 chats · 1 working". */
export function chatSummary(chats: NoteChat[]): string {
	const state = leadingState(chats);
	if (!state) return '';
	const total = `${chats.length} ${chats.length === 1 ? 'chat' : 'chats'}`;
	if (state === 'waiting') return `${total} · needs your reply`;
	const working = chats.filter((chat) => chat.state === 'working').length;
	if (working > 0) return `${total} · ${chats.length === 1 ? '' : `${working} `}working`;
	return `${total} · ${CHAT_STATES[state].label.toLowerCase()}`;
}

/** Go to a chat; the Notes window makes room for it. */
export async function openNoteChat(chat: NoteChat): Promise<void> {
	await flushNoteSave();
	closeNotesDialog();
	await openSession(chat.project_id, chat.session_id);
}
