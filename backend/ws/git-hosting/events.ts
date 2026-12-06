/**
 * The one event git hosting pushes: something about a project's repository or
 * its items changed — an item was edited, a pull request opened or merged, the
 * pin or behaviour changed. Clients reload what they are showing.
 *
 * Project-scoped rather than global: two people looking at different projects
 * have no reason to refetch because of each other.
 */

import { t } from 'elysia';
import { createRouter } from '$shared/utils/ws-server';
import { ws } from '$backend/utils/ws';

export function announceHostingChanged(projectId: string): void {
	ws.emit.project(projectId, 'git-hosting:changed', { projectId });
}

export const eventsHandler = createRouter()
	.emit('git-hosting:changed', t.Object({
		projectId: t.String()
	}));
