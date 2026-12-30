/**
 * What sending a mentioned task would do to it: the column it would move to,
 * by its column's rule. Asked of the server, since the message box can hold a
 * task of a scope the Notes window is not showing.
 */

import ws from '$frontend/utils/ws';
import { debug } from '$shared/utils/logger';

const targets = $state<Record<string, string | null>>({});

/** The column this note moves to when it is sent; null when it stays, or until known. */
export function sendTargetOf(noteId: string | undefined): string | null {
	return noteId ? (targets[noteId] ?? null) : null;
}

async function load(ids: string[]): Promise<void> {
	try {
		const res = await ws.http('notes:send-targets', { ids });
		for (const { id, column } of res.targets) targets[id] = column;
	} catch (error) {
		debug.warn('notes', 'Asking where sent tasks go failed:', error);
	}
}

/** Keep the answer right for these notes while they are in a message box. Returns how to stop. */
export function watchSendTargets(ids: string[]): () => void {
	if (ids.length === 0) return () => {};
	void load(ids);
	return ws.on('notes:changed', () => void load(ids));
}
