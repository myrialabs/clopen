<script lang="ts">
	import { untrack } from 'svelte';
	import { scale } from 'svelte/transition';
	import { cubicOut } from 'svelte/easing';
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import { sessionState } from '$frontend/stores/core/sessions.svelte';
	import { projectState } from '$frontend/stores/core/projects.svelte';
	import { getSessionBackgroundTasks, toServerTime } from '$frontend/stores/core/presence.svelte';
	import {
		backgroundTasksUi,
		closeBackgroundTasks,
		markFailuresSeen,
		moveToBackground,
		readBackgroundOutput,
		stopBackgroundTask,
		taskClock
	} from '$frontend/stores/ui/background-tasks.svelte';
	import { addNotification } from '$frontend/stores/ui/notification.svelte';
	import { groupBackgroundTasks, visibleBackgroundTasks } from '$frontend/utils/chat/background-tasks';
	import { anchoredPopover } from '$frontend/utils/anchored-popover';
	import { portal } from '$frontend/utils/portal';
	import { cleanTerminalOutput, processAnsiCodes } from '$frontend/utils/terminal-formatter';
	import { formatDuration } from '$frontend/utils/format';
	import type { TrackedBackgroundTask } from '$shared/types/unified';

	/**
	 * How soon the open task's output is read again after the last read
	 * answered. Short enough to read as live; an unchanged output costs only a
	 * version check (see chat:background-output).
	 */
	const OUTPUT_POLL_MS = 500;

	const chatSessionId = $derived(sessionState.currentSession?.id ?? null);

	const allTasks = $derived(
		chatSessionId ? getSessionBackgroundTasks(chatSessionId, projectState.currentProject?.id) : []
	);
	const serverNow = $derived(toServerTime(taskClock.now));
	// Opened from a tool call's badge: that call's work only, however new. From
	// the status row: all.
	const focusId = $derived(backgroundTasksUi.focusTaskId);
	const tasks = $derived(focusId ? allTasks.filter((t) => t.id === focusId) : visibleBackgroundTasks(allTasks, serverNow));
	const groups = $derived(groupBackgroundTasks(tasks));

	let expandedId = $state<string | null>(null);
	let outputs = $state<Record<string, { text: string; version: string }>>({});
	/** Ended tasks whose output could not be read any more. */
	let unreadable = $state<Record<string, boolean>>({});
	let stopping = $state<Record<string, boolean>>({});
	let moving = $state<Record<string, boolean>>({});
	/** A call just moved to the background: opened once it is listed there. */
	let movedToolUseId = $state<string | null>(null);

	// Failures listed while open count as seen once it closes — not before, or
	// the status row would drop the button this hangs off.
	const listedFailures = new Set<string>();
	$effect(() => {
		if (backgroundTasksUi.open) {
			for (const task of tasks) if (task.status === 'failed') listedFailures.add(task.id);
		} else if (listedFailures.size > 0) {
			const ids = [...listedFailures];
			listedFailures.clear();
			untrack(() => markFailuresSeen(ids));
		}
	});

	// Nothing left to show (the turn ended, or the chat changed): close.
	$effect(() => {
		if (backgroundTasksUi.open && tasks.length === 0) untrack(() => closeBackgroundTasks());
	});

	// Opening picks the task to show: the one asked for, else the only one
	// running, else — with nothing running — the one that failed last.
	$effect(() => {
		if (!backgroundTasksUi.open) return;
		const focus = backgroundTasksUi.focusTaskId;
		untrack(() => {
			const running = tasks.filter((t) => t.status === 'running' && t.canReadOutput);
			const failed = running.length === 0 ? tasks.filter((t) => t.status === 'failed' && outlivesRun(t)).at(-1) : undefined;
			expandedId = focus ?? (running.length === 1 ? running[0].id : failed?.id ?? null);
			outputs = {};
			unreadable = {};
			stopping = {};
			moving = {};
			movedToolUseId = null;
		});
	});

	const expandedTask = $derived(tasks.find((t) => t.id === expandedId) ?? null);
	const expandedRunning = $derived(expandedTask?.status === 'running');
	const readId = $derived(
		backgroundTasksUi.open && expandedTask?.canReadOutput && (expandedRunning || outlivesRun(expandedTask)) ? expandedTask.id : null
	);

	/** A detached process logs to a file, still there after it ended; an engine's own task takes its output with it. */
	function outlivesRun(task: TrackedBackgroundTask): boolean {
		return task.origin === 'kept' && !!task.canReadOutput;
	}

	$effect(() => {
		if (!movedToolUseId) return;
		const task = tasks.find((t) => t.toolUseId === movedToolUseId && t.origin !== 'foreground');
		if (!task) return;
		expandedId = task.id;
		movedToolUseId = null;
	});

	// Follow the open task's output while it runs: read, wait, read again —
	// never two reads at once, so a slow answer cannot pile up behind itself.
	// A reply for a task that is no longer the open one is dropped. One that
	// ended is read once more, for its last lines.
	$effect(() => {
		const taskId = readId;
		const live = expandedRunning;
		const sessionId = chatSessionId;
		if (!taskId || !sessionId) return;
		let cancelled = false;
		let timer: ReturnType<typeof setTimeout> | null = null;
		const read = async () => {
			const result = await readBackgroundOutput(sessionId, taskId, untrack(() => outputs[taskId]?.version));
			if (cancelled) return;
			if (result && !('unchanged' in result)) {
				outputs[taskId] = { text: cleanTerminalOutput(result.output), version: result.version };
			}
			if (live) timer = setTimeout(read, OUTPUT_POLL_MS);
			else if (!result) unreadable[taskId] = true;
		};
		void read();
		return () => {
			cancelled = true;
			if (timer) clearTimeout(timer);
		};
	});

	function toggle(task: TrackedBackgroundTask) {
		if (!task.canReadOutput) return;
		expandedId = expandedId === task.id ? null : task.id;
	}

	async function stop(task: TrackedBackgroundTask) {
		if (!chatSessionId || stopping[task.id]) return;
		stopping[task.id] = true;
		const stopped = await stopBackgroundTask(chatSessionId, task.id);
		// On success the task leaves the list through presence; on failure, let
		// the user try again.
		if (!stopped) stopping[task.id] = false;
	}

	async function move(task: TrackedBackgroundTask) {
		if (!chatSessionId || moving[task.id]) return;
		moving[task.id] = true;
		if (await moveToBackground(chatSessionId, task.id)) {
			movedToolUseId = task.toolUseId ?? null;
			return;
		}
		moving[task.id] = false;
		// It may simply have finished first.
		if (!allTasks.some((t) => t.id === task.id)) return;
		addNotification({
			type: 'error',
			title: 'Could not move it to the background',
			message: 'The AI is still waiting for it to finish',
			duration: 4000
		});
	}

	function elapsed(task: TrackedBackgroundTask): string {
		const end = task.endedAt ? Date.parse(task.endedAt) : serverNow;
		return formatDuration(end - Date.parse(task.startedAt));
	}

	function kindIcon(task: TrackedBackgroundTask) {
		if (task.kind === 'agent') return 'lucide:bot';
		if (task.kind === 'workflow') return 'lucide:workflow';
		return 'lucide:square-terminal';
	}

	const STATUS_LABEL: Record<TrackedBackgroundTask['status'], string> = {
		running: 'Running',
		completed: 'Finished',
		failed: 'Failed',
		stopped: 'Stopped'
	};

	// Keep the newest output in view unless the user scrolled up to read.
	function followBottom(node: HTMLElement, _text: string) {
		node.scrollTop = node.scrollHeight;
		return {
			update() {
				const nearBottom = node.scrollHeight - node.scrollTop - node.clientHeight < 40;
				if (nearBottom) node.scrollTop = node.scrollHeight;
			}
		};
	}
</script>

{#if backgroundTasksUi.open && tasks.length > 0}
	<div use:portal class="fixed inset-0" style="z-index: 9998;" onclick={closeBackgroundTasks} aria-hidden="true"></div>
	<div
		use:portal
		use:anchoredPopover={{ anchor: backgroundTasksUi.anchor, onClose: closeBackgroundTasks, maxHeight: 480, gap: 8, align: focusId ? 'start' : 'end' }}
		style="position: fixed; z-index: 9999;"
		class="origin-bottom bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl shadow-xl overflow-hidden w-[28rem] max-w-[calc(100vw-1rem)] flex flex-col"
		role="dialog"
		aria-label={focusId ? 'Background task' : 'Tasks'}
		transition:scale={{ duration: 130, easing: cubicOut, start: 0.95, opacity: 0 }}
	>
		<div class="flex items-center gap-2 pl-3 pr-1.5 py-1.5 border-b border-slate-200 dark:border-slate-700 flex-shrink-0">
			<span class="flex-1 text-xs font-semibold text-slate-700 dark:text-slate-200">{focusId ? 'Background task' : 'Tasks'}</span>
			<button
				type="button"
				class="flex items-center justify-center w-7 h-7 pointer-coarse:w-9 pointer-coarse:h-9 rounded-md text-slate-500 hover:text-slate-800 dark:hover:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-700 transition-colors"
				onclick={closeBackgroundTasks}
				title="Close"
				aria-label="Close"
			>
				<Icon name="lucide:x" class="w-4 h-4" />
			</button>
		</div>

		<div class="overflow-y-auto">
		{#each groups as group (group.id)}
		{#if !focusId}
			<h3 class="px-3 pt-2 pb-0.5 text-3xs font-semibold text-slate-500 dark:text-slate-400">{group.label}</h3>
		{/if}
		<ul class="divide-y divide-slate-100 dark:divide-slate-700/60">
			{#each group.tasks as task (task.id)}
				{@const running = task.status === 'running'}
				{@const expanded = expandedId === task.id && !!task.canReadOutput}
				{@const output = outputs[task.id]}
				<li>
					<div class="flex items-center gap-2 pl-3 pr-1.5 py-2">
						<button
							type="button"
							class="flex items-center gap-2.5 flex-1 min-w-0 text-left rounded-md focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-violet-500
								{task.canReadOutput ? 'cursor-pointer' : 'cursor-default'}"
							onclick={() => toggle(task)}
							aria-expanded={task.canReadOutput ? expanded : undefined}
							title={task.command ?? task.title}
						>
							<span class="relative flex-shrink-0 flex items-center justify-center w-6 h-6 rounded-md bg-slate-100 dark:bg-slate-700/70">
								<Icon name={kindIcon(task)} class="w-3.5 h-3.5 text-slate-600 dark:text-slate-300" />
								<span
									class="absolute -top-0.5 -right-0.5 w-2 h-2 rounded-full ring-2 ring-white dark:ring-slate-800
										{running ? 'bg-emerald-500 animate-pulse' : task.status === 'failed' ? 'bg-red-500' : 'bg-slate-400'}"
								></span>
							</span>
							<span class="flex-1 min-w-0">
								<span class="block text-xs font-medium text-slate-800 dark:text-slate-100 truncate">{task.title}</span>
								<span class="flex items-center gap-1.5 text-3xs text-slate-500 dark:text-slate-400 min-w-0">
									{#if task.command && task.command !== task.title}
										<code class="font-mono truncate min-w-0">{task.command}</code>
										<span aria-hidden="true">·</span>
									{/if}
									<span class="flex-shrink-0 tabular-nums">
										{running ? `${task.origin === 'kept' ? 'Keeps running · ' : ''}${elapsed(task)}` : `${STATUS_LABEL[task.status]} · ${elapsed(task)}`}
									</span>
								</span>
							</span>
							{#if task.canReadOutput}
								<Icon
									name="lucide:chevron-down"
									class="w-3.5 h-3.5 flex-shrink-0 text-slate-400 transition-transform {expanded ? 'rotate-180' : ''}"
								/>
							{/if}
						</button>
						{#if running && task.origin === 'foreground' && task.canMoveToBackground}
							<button
								type="button"
								class="flex-shrink-0 flex items-center gap-1 h-7 pointer-coarse:h-9 px-2 rounded-md text-xs font-medium text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
								onclick={() => move(task)}
								disabled={moving[task.id]}
								aria-label="Move {task.title} to the background"
								title="The AI continues while this keeps running"
							>
								<Icon name={moving[task.id] ? 'lucide:loader-circle' : 'lucide:arrow-down-to-line'} class="w-3 h-3 {moving[task.id] ? 'animate-spin' : ''}" />
								<span class="hidden sm:inline">Move to background</span>
							</button>
						{/if}
						{#if running && task.canStop}
							<button
								type="button"
								class="flex-shrink-0 flex items-center gap-1 h-7 pointer-coarse:h-9 px-2 rounded-md text-xs font-medium text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/50 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
								onclick={() => stop(task)}
								disabled={stopping[task.id]}
								aria-label="Stop {task.title}"
							>
								<Icon name={stopping[task.id] ? 'lucide:loader-circle' : 'lucide:square'} class="w-3 h-3 {stopping[task.id] ? 'animate-spin' : ''}" />
								Stop
							</button>
						{/if}
					</div>

					{#if expanded}
						<div class="px-3 pb-3">
							{#if !output && !running && (unreadable[task.id] || !outlivesRun(task))}
								<p class="text-3xs text-slate-500 dark:text-slate-400">The output is no longer available.</p>
							{:else if !output}
								<p class="text-3xs text-slate-500 dark:text-slate-400">Reading output…</p>
							{:else if !output.text.trim()}
								<p class="text-3xs text-slate-500 dark:text-slate-400">No output yet.</p>
							{:else}
								<pre
									use:followBottom={output.text}
									class="max-h-60 overflow-auto rounded-md bg-slate-50 dark:bg-slate-900/70 border border-slate-200 dark:border-slate-700 p-2 text-3xs leading-relaxed font-mono text-slate-700 dark:text-slate-300 whitespace-pre-wrap break-words">{@html processAnsiCodes(output.text)}</pre>
							{/if}
						</div>
					{/if}
				</li>
			{/each}
		</ul>
		{/each}
		</div>
	</div>
{/if}
