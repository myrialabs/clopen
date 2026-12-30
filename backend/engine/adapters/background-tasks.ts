/**
 * The background work of one run, in the shape every adapter reports.
 *
 * Engines describe background work in pieces that arrive in no fixed order:
 * Claude sends the live list (`background_tasks_changed`) apart from the event
 * naming the tool call that started a task (`task_started`) and the one saying
 * how it ended (`task_notification`); Qwen only sends the bookends; Copilot
 * only says "something changed". Each adapter feeds what it gets in here and
 * emits what comes out, so the list, the start time, the command and the end
 * status are worked out once, the same way, for every engine.
 */

import type {
	BackgroundTask,
	BackgroundTaskEndStatus,
	BackgroundTaskKind,
	BackgroundWorkEvent
} from '$shared/types/unified';

/** A live task as an engine reports it — the tracker fills in the rest. */
export type ReportedBackgroundTask = Omit<BackgroundTask, 'startedAt' | 'command'> & {
	startedAt?: string;
	command?: string;
};

/** Sort an engine's task type ("local_bash", "local_agent", "shell"…) into a kind. */
export function backgroundTaskKind(taskType: string | undefined): BackgroundTaskKind {
	const type = (taskType ?? '').toLowerCase();
	if (type.includes('bash') || type.includes('shell') || type.includes('monitor')) return 'shell';
	if (type.includes('workflow')) return 'workflow';
	if (type.includes('agent')) return 'agent';
	return 'other';
}

export class BackgroundTaskTracker {
	private live = new Map<string, BackgroundTask>();
	private startedAt = new Map<string, string>();
	private toolUseIds = new Map<string, string>();
	private endStatus = new Map<string, BackgroundTaskEndStatus>();
	private commands = new Map<string, string>();
	private calledAt = new Map<string, string>();

	/**
	 * Remember a tool call that may go to the background: the command it ran,
	 * and when — work moved there while running started with its call, not with
	 * the move.
	 */
	noteCall(toolUseId: string, command?: string, at = new Date().toISOString()): void {
		if (!toolUseId) return;
		if (command) this.commands.set(toolUseId, command);
		if (!this.calledAt.has(toolUseId)) this.calledAt.set(toolUseId, at);
	}

	/**
	 * Name the tool call that started a task. Returns true when a task already
	 * listed gained it — the list should then be sent again.
	 */
	linkToolUse(taskId: string, toolUseId: string | undefined): boolean {
		if (!toolUseId || this.toolUseIds.get(taskId) === toolUseId) return false;
		this.toolUseIds.set(taskId, toolUseId);
		return this.live.has(taskId);
	}

	/** Record how a task ended; used when it leaves the list. */
	noteEnded(taskId: string, status: BackgroundTaskEndStatus): void {
		this.endStatus.set(taskId, status);
	}

	/** Whether a task is in the live list. */
	has(taskId: string): boolean {
		return this.live.has(taskId);
	}

	/** The tool call that started a live task, when known. */
	toolUseIdOf(taskId: string): string | undefined {
		return this.toolUseIds.get(taskId) ?? this.live.get(taskId)?.toolUseId;
	}

	/**
	 * Replace the live list (REPLACE semantics: whatever is missing has ended)
	 * and return the event to emit.
	 */
	replace(sessionId: string, tasks: ReportedBackgroundTask[]): BackgroundWorkEvent {
		const next = new Map<string, BackgroundTask>();
		for (const task of tasks) {
			if (task.toolUseId) this.toolUseIds.set(task.id, task.toolUseId);
			if (!this.startedAt.has(task.id)) {
				const calledAt = this.calledAt.get(this.toolUseIds.get(task.id) ?? '');
				this.startedAt.set(task.id, task.startedAt ?? calledAt ?? new Date().toISOString());
			}
			next.set(task.id, { ...task, startedAt: this.startedAt.get(task.id)! });
		}

		const ended: NonNullable<BackgroundWorkEvent['ended']> = [];
		for (const id of this.live.keys()) {
			if (next.has(id)) continue;
			ended.push({ id, status: this.endStatus.get(id) ?? 'completed' });
			this.startedAt.delete(id);
			this.toolUseIds.delete(id);
			this.endStatus.delete(id);
		}

		this.live = next;
		const event = this.snapshot(sessionId);
		return ended.length > 0 ? { ...event, ended } : event;
	}

	/** Add one task to the live list (engines that only report starts). */
	add(sessionId: string, task: ReportedBackgroundTask): BackgroundWorkEvent {
		const others = [...this.live.values()].filter((t) => t.id !== task.id);
		return this.replace(sessionId, [...others, task]);
	}

	/** Take one task off the live list (engines that only report ends). */
	remove(sessionId: string, taskId: string, status: BackgroundTaskEndStatus): BackgroundWorkEvent | null {
		if (!this.live.has(taskId)) return null;
		this.noteEnded(taskId, status);
		return this.replace(sessionId, [...this.live.values()].filter((t) => t.id !== taskId));
	}

	/** The current list as an event. */
	snapshot(sessionId: string): BackgroundWorkEvent {
		return {
			type: 'background_work',
			sessionId,
			tasks: [...this.live.values()].map((task) => {
				const toolUseId = this.toolUseIds.get(task.id) ?? task.toolUseId;
				const command = task.command ?? (toolUseId ? this.commands.get(toolUseId) : undefined);
				return {
					...task,
					...(toolUseId && { toolUseId }),
					...(command && { command })
				};
			})
		};
	}
}
