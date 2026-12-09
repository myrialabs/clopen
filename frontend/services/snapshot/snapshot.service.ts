/**
 * Snapshot Service - WebSocket Implementation
 *
 * Timeline, restore preview, restore and its undo. The flow that ties them
 * to the restore dialog lives in restore-flow.ts.
 */

import ws from '$frontend/utils/ws';
import type { TimelineResponse } from '$frontend/components/checkpoint/timeline/types';
import type { RestoreChoice, RestoreOutcome, RestorePreview } from '$shared/types/restore';

export type { RestoreItem, RestorePreview, RestoreChoice, RestoreGroup } from '$shared/types/restore';

/** What a restore did, and whether it can be taken back. */
export interface RestoreResult extends RestoreOutcome {
	restoredTo: { messageId: string; timestamp: string };
	canUndo: boolean;
}

/** One listed file then and now, for the restore dialog's comparison. */
export interface RestoreFileCompare {
	before: string | null;
	after: string | null;
	binary: boolean;
	tooLarge: boolean;
}

class SnapshotService {
	/**
	 * Get timeline data for a session
	 */
	async getTimeline(sessionId: string): Promise<TimelineResponse> {
		return ws.http('snapshot:get-timeline', { sessionId });
	}

	/**
	 * The files restoring to `messageId` would ask about: everything changed
	 * since then without this chat's AI doing it.
	 */
	async previewRestore(messageId: string, sessionId: string): Promise<RestorePreview> {
		return ws.http('snapshot:preview-restore', { messageId, sessionId });
	}

	/** Restore to a checkpoint; `choice` picks which listed files go back (their defaults without it). */
	async restore(messageId: string, sessionId: string, choice?: RestoreChoice): Promise<RestoreResult> {
		return ws.http('snapshot:restore', { messageId, sessionId, choice });
	}

	/** Take the session's last restore back. */
	async undoRestore(sessionId: string): Promise<{ filesRestored: number }> {
		return ws.http('snapshot:undo-restore', { sessionId });
	}

	async readRestoreFile(sessionId: string, path: string, targetHash: string): Promise<RestoreFileCompare> {
		return ws.http('snapshot:read-restore-file', { sessionId, path, targetHash });
	}
}

// Export singleton instance
export const snapshotService = new SnapshotService();

// Export class
export { SnapshotService };
