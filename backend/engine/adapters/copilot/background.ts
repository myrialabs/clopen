/**
 * Copilot background work → the shape every adapter reports.
 *
 * Copilot's `session.background_tasks_changed` carries no payload — it only
 * says the list changed — so the adapter reads the list with
 * `session.rpc.tasks.list()` and folds it in here. Shells and agents are
 * listed; client-owned tasks belong to an extension, not to the chat.
 *
 * Shapes from `@microsoft/copilot-sdk` dist/generated/rpc.d.ts (TaskInfo,
 * TaskShellInfo, TaskAgentInfo), kept structural so an added field or task
 * type never breaks the adapter.
 */

import type { BackgroundTaskEndStatus, BackgroundWorkEvent } from '$shared/types/unified';
import type { BackgroundTaskTracker, ReportedBackgroundTask } from '../background-tasks';

export interface CopilotTaskInfo {
	type: string;
	id: string;
	status: string;
	description?: string;
	startedAt?: string;
	/** Shell tasks */
	command?: string;
	/** Agent tasks */
	toolCallId?: string;
	displayName?: string;
}

function endStatus(status: string): BackgroundTaskEndStatus | null {
	if (status === 'completed') return 'completed';
	if (status === 'failed') return 'failed';
	if (status === 'cancelled') return 'stopped';
	return null; // running, idle — still live
}

/**
 * Fold Copilot's task list into the run's tracker and return the event to emit.
 * A shell task does not name the tool call that started it, so it is matched
 * by its command to the run's latest shell call with that command.
 */
export function copilotBackgroundWork(
	tracker: BackgroundTaskTracker,
	sessionId: string,
	tasks: CopilotTaskInfo[],
	shellCallByCommand: ReadonlyMap<string, string> = new Map()
): BackgroundWorkEvent {
	const live: ReportedBackgroundTask[] = [];
	for (const task of tasks) {
		if (task.type !== 'shell' && task.type !== 'agent') continue;
		const ended = endStatus(task.status);
		if (ended) {
			tracker.noteEnded(task.id, ended);
			continue;
		}
		live.push(task.type === 'shell'
			? {
				id: task.id,
				kind: 'shell',
				title: task.description || task.command || 'Shell command',
				...(task.command && { command: task.command }),
				...(task.command && shellCallByCommand.has(task.command) && { toolUseId: shellCallByCommand.get(task.command) }),
				...(task.startedAt && { startedAt: task.startedAt }),
				canReadOutput: true,
				canStop: true
			}
			: {
				id: task.id,
				kind: 'agent',
				title: task.displayName || task.description || 'Agent',
				...(task.toolCallId && { toolUseId: task.toolCallId }),
				...(task.startedAt && { startedAt: task.startedAt }),
				canStop: true
			});
	}
	return tracker.replace(sessionId, live);
}

/** Most output kept per shell call — its end, like the CLIs keep theirs. */
export const SHELL_OUTPUT_LIMIT = 64 * 1024;
/** Most shell calls a run keeps output for; the oldest is dropped first. */
export const SHELL_OUTPUT_CALLS = 32;

export interface ShellOutputBuffer {
	text: string;
	/** True once the start of the output was dropped to stay under the limit. */
	truncated: boolean;
}

/**
 * Fold one `tool.shell_output` chunk into the run's buffers. The runtime sends
 * append-only chunks per tool call (stdout and stderr interleaved as they
 * arrived), live only — nothing is replayed after a resume, so a call with no
 * buffer is read through `tasks.getProgress` instead.
 */
export function appendShellOutput(buffers: Map<string, ShellOutputBuffer>, toolCallId: string, text: string): void {
	if (!toolCallId || !text) return;
	let buffer = buffers.get(toolCallId);
	if (!buffer) {
		if (buffers.size >= SHELL_OUTPUT_CALLS) {
			const oldest = buffers.keys().next().value;
			if (oldest !== undefined) buffers.delete(oldest);
		}
		buffer = { text: '', truncated: false };
		buffers.set(toolCallId, buffer);
	}
	buffer.text += text;
	if (buffer.text.length > SHELL_OUTPUT_LIMIT) {
		buffer.text = buffer.text.slice(buffer.text.length - SHELL_OUTPUT_LIMIT);
		buffer.truncated = true;
	}
}
