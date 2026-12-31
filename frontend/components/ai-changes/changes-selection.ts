import type { TurnChanges, TurnFileChange } from '$frontend/utils/ai-change-index';

export type ChangesTab = 'all' | 'message';

/** The open file: what one message did to it, or everything the chat did (`turn` null). */
export interface Selection {
	turn: TurnChanges | null;
	file: TurnFileChange;
}
