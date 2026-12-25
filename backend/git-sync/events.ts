import { ws } from '$backend/utils/ws';

/** Notify open Git Sync panels that portable settings, profiles or skills changed. */
export function emitGitSyncChanged(userId?: string): void {
	if (userId) ws.emit.user(userId, 'git-sync:changed', {});
	else ws.emit.global('git-sync:changed', {});
}
