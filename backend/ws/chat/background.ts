/**
 * Chat Background Work
 *
 * The commands and agents an engine runs in the background for a chat, and
 * the processes the AI started with `clopen-detach` (backend/agent-processes).
 * Which ones exist reaches every device through presence; reading one's
 * latest output and stopping one go through here.
 *
 * - chat:background-output (HTTP) - The latest output of one task
 * - chat:background-stop (HTTP) - Stop one task
 * - chat:background-move (HTTP) - Move a command or agent the turn waits on to the background
 */

import { t } from 'elysia';
import { createRouter } from '$shared/utils/ws-server';
import { streamManager } from '../../chat/stream-manager';
import { agentProcesses } from '../../agent-processes/manager';
import { broadcastPresence } from '../projects/status';
import { requireSessionAccess } from '../access';
import { debug } from '$shared/utils/logger';

// Processes AI kept running came, went or were stopped: every device's list
// follows presence.
agentProcesses.on('changed', () => {
	broadcastPresence().catch((err) => {
		debug.warn('chat', 'Presence broadcast error on agent-process change:', err);
	});
});

/** Ids of processes started with clopen-detach; everything else is the engine's. */
const isKept = (taskId: string) => taskId.startsWith('proc:');

export const backgroundHandler = createRouter()
	// Polled while a task's output is open. The client sends the version it
	// shows; an unchanged output answers `unchanged` instead of the text again.
	.http('chat:background-output', {
		data: t.Object({
			chatSessionId: t.String(),
			taskId: t.String(),
			version: t.Optional(t.String())
		}),
		response: t.Union([
			t.Object({
				output: t.String(),
				truncated: t.Boolean(),
				version: t.String()
			}),
			t.Object({ unchanged: t.Literal(true) }),
			t.Null()
		])
	}, async ({ data }) => {
		const session = requireSessionAccess(data.chatSessionId);
		const result = isKept(data.taskId)
			? await agentProcesses.readOutput(session.project_id, data.taskId)
			: await streamManager.readBackgroundOutput(data.chatSessionId, session.project_id, data.taskId);
		if (!result) return null;
		const version = Bun.hash(result.output).toString(36);
		if (data.version === version) return { unchanged: true as const };
		return { output: result.output, truncated: result.truncated, version };
	})

	.http('chat:background-stop', {
		data: t.Object({
			chatSessionId: t.String(),
			taskId: t.String()
		}),
		response: t.Object({
			stopped: t.Boolean()
		})
	}, async ({ data }) => {
		const session = requireSessionAccess(data.chatSessionId);
		const stopped = isKept(data.taskId)
			? await agentProcesses.stop(session.project_id, data.taskId)
			: await streamManager.stopBackgroundTask(data.chatSessionId, session.project_id, data.taskId);
		return { stopped };
	})

	.http('chat:background-move', {
		data: t.Object({
			chatSessionId: t.String(),
			taskId: t.String()
		}),
		response: t.Object({
			moved: t.Boolean()
		})
	}, async ({ data }) => {
		const session = requireSessionAccess(data.chatSessionId);
		return { moved: await streamManager.moveToBackground(data.chatSessionId, session.project_id, data.taskId) };
	});
