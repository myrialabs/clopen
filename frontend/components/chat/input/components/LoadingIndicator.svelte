<script lang="ts">
	/**
	 * The status row at the top of the composer. Left: what the AI is doing —
	 * the loading text and how long it has worked, a retry, a question waiting
	 * for an answer. Right: what it has running and the way to the list.
	 * Neither ever replaces the other. After the turn the row stays while
	 * there are tasks to show, and is theirs: from the left, clickable as a
	 * whole, like the files-changed row below it.
	 *
	 * Inside the input box, like AiChangesSummary: a bar of its own above it
	 * read as a second, empty input whenever only the loading text was there.
	 */
	import { appState } from '$frontend/stores/core/app.svelte';
	import { sessionState } from '$frontend/stores/core/sessions.svelte';
	import { projectState } from '$frontend/stores/core/projects.svelte';
	import { getSessionBackgroundTasks, getSessionEngineStatus, getSessionTurnStart, toServerTime } from '$frontend/stores/core/presence.svelte';
	import { backgroundTasksUi, openBackgroundTasks, closeBackgroundTasks, seenFailures, taskClock } from '$frontend/stores/ui/background-tasks.svelte';
	import { visibleBackgroundTasks } from '$frontend/utils/chat/background-tasks';
	import { formatDuration } from '$frontend/utils/format';
	import { describeEngineActivity } from '$shared/utils/engine-status';
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import { slide } from 'svelte/transition';

	interface Props {
		visibleLoadingText: string;
	}

	const { visibleLoadingText }: Props = $props();

	const serverNow = $derived(toServerTime(taskClock.now));

	const allTasks = $derived(
		sessionState.currentSession?.id
			? getSessionBackgroundTasks(sessionState.currentSession.id, projectState.currentProject?.id)
			: []
	);
	const hasRunning = $derived(allTasks.some((task) => task.status === 'running'));
	const shownTasks = $derived(visibleBackgroundTasks(allTasks, serverNow));
	const running = $derived(shownTasks.filter((task) => task.status === 'running' && !task.fromOtherChat));
	const single = $derived(running.length === 1 ? running[0] : null);
	// Another chat's server serves this one too, but is not this chat's news.
	const elsewhere = $derived(shownTasks.filter((task) => task.status === 'running' && task.fromOtherChat).length);
	const elsewhereLabel = $derived(`${elsewhere} running in ${elsewhere === 1 ? 'another chat' : 'other chats'}`);
	// Pointed at until the list was opened, also after the turn.
	const failedTasks = $derived(shownTasks.filter((task) => task.status === 'failed' && !seenFailures.ids.includes(task.id)));
	const failed = $derived(failedTasks.length);
	const hasTasks = $derived(running.length > 0 || elsewhere > 0 || failed > 0);

	let tasksButton = $state<HTMLButtonElement | null>(null);

	function toggleTasks() {
		if (backgroundTasksUi.open) closeBackgroundTasks();
		else if (tasksButton) openBackgroundTasks(tasksButton);
	}

	// The button is another one during a turn than after it: an open list follows.
	$effect(() => {
		if (tasksButton && backgroundTasksUi.open && !backgroundTasksUi.focusTaskId) backgroundTasksUi.anchor = tasksButton;
	});

	const nameOf = (task: (typeof shownTasks)[number]) => (task.kind === 'shell' && task.command) || task.title;
	const taskIcon = $derived(
		single?.kind === 'agent' ? 'lucide:bot' : single?.kind === 'workflow' ? 'lucide:workflow' : 'lucide:square-terminal'
	);

	const tasksLabel = $derived(
		[
			failed > 0 ? `${failed} failed` : '',
			running.length > 0 ? `${running.length} running` : '',
			elsewhere > 0 ? elsewhereLabel : ''
		].filter(Boolean).join(', ')
	);

	// The engine is retrying a failed model request, or has gone quiet — say
	// which, with a live countdown / elapsed time, instead of a bare spinner.
	const engineStatus = $derived(
		sessionState.currentSession?.id
			? getSessionEngineStatus(sessionState.currentSession.id, projectState.currentProject?.id)
			: null
	);
	const engineStatusText = $derived(engineStatus ? describeEngineActivity(engineStatus, serverNow) : '');

	const waitingInput = $derived(appState.isLoading && appState.isWaitingInput);
	const retrying = $derived(!waitingInput && engineStatus?.kind === 'retrying');
	const amber = $derived(appState.isLoading && (waitingInput || retrying));

	const turnStart = $derived(
		sessionState.currentSession?.id
			? getSessionTurnStart(sessionState.currentSession.id, projectState.currentProject?.id)
			: null
	);
	// Not beside a retry or silence, which count their own time.
	const worked = $derived(turnStart !== null && !engineStatus && !waitingInput ? serverNow - turnStart : 0);

	$effect(() => {
		// Ticks while anything runs: elapsed times, and a task becoming worth showing.
		if (!appState.isLoading && !hasRunning) return;
		taskClock.now = Date.now();
		const timer = setInterval(() => { taskClock.now = Date.now(); }, 1000);
		return () => clearInterval(timer);
	});
</script>

{#if appState.isLoading || hasTasks}
	<div
		class="@container border-b border-slate-200 dark:border-slate-700 {amber
			? 'bg-amber-50 dark:bg-amber-950/50 text-amber-700 dark:text-amber-300'
			: 'text-slate-600 dark:text-slate-300'}"
		transition:slide={{ duration: 200 }}
	>
		{#if appState.isLoading}
			<div class="flex items-center gap-2 min-h-9 pl-4 pr-2">
				<div class="flex items-center gap-2.5 min-w-0 py-1.5 text-sm font-medium">
					{#if waitingInput}
						<Icon name="lucide:message-circle-question-mark" class="w-4 h-4 shrink-0" />
						<span class="min-w-0 truncate">Waiting for your input</span>
					{:else if engineStatus}
						<Icon
							name={retrying ? 'lucide:refresh-cw' : 'lucide:hourglass'}
							class="w-4 h-4 shrink-0 {retrying ? 'animate-spin' : ''}"
						/>
						<!-- Wraps rather than truncates: the cause and the countdown are the point. -->
						<span class="min-w-0 break-words">{engineStatusText}</span>
					{:else}
						<span class="relative flex w-2 h-2 mx-1 shrink-0" aria-hidden="true">
							<span class="absolute inset-0 rounded-full bg-violet-500 opacity-60 animate-ping"></span>
							<span class="relative w-2 h-2 rounded-full bg-violet-500"></span>
						</span>
						<!-- Typed out letter by letter: not for a screen reader to follow. -->
						<span class="shimmer min-w-0 truncate" aria-hidden="true">{visibleLoadingText}</span>
						<span class="sr-only">The AI is working</span>
					{/if}
				</div>
				{#if worked >= 1000}
					<span
						class="shrink-0 text-xs tabular-nums text-slate-500 dark:text-slate-400"
						title="How long the AI has been working"
					>
						{formatDuration(worked)}
					</span>
				{/if}

				{#if hasTasks}
					<button
						bind:this={tasksButton}
						type="button"
						class="ml-auto flex items-center gap-2 h-7 pointer-coarse:h-9 px-2 min-w-0 shrink-0 max-w-[55%] rounded-lg text-xs font-medium text-slate-600 dark:text-slate-300 hover:bg-slate-200/70 dark:hover:bg-slate-700 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500"
						onclick={toggleTasks}
						aria-haspopup="dialog"
						aria-expanded={backgroundTasksUi.open}
						aria-label="Show tasks: {tasksLabel}"
						title={tasksLabel}
					>
						{#if failed > 0}
							<span class="flex items-center gap-1 shrink-0 text-red-600 dark:text-red-400">
								<Icon name="lucide:circle-alert" class="w-3.5 h-3.5" />
								{failed} failed
							</span>
						{/if}
						{#if running.length > 0}
							<span class="flex items-center gap-1.5 min-w-0">
								<Icon
									name={taskIcon}
									class="w-3.5 h-3.5 shrink-0"
								/>
								{#if single}
									<!-- A narrow chat keeps the icon and the time. -->
									{#if single.kind === 'shell' && single.command}
										<code class="hidden @md:block font-mono truncate min-w-0">{single.command}</code>
									{:else}
										<span class="hidden @md:block truncate min-w-0">{single.title}</span>
									{/if}
									<span class="shrink-0 tabular-nums">{formatDuration(serverNow - Date.parse(single.startedAt))}</span>
								{:else}
									<span class="shrink-0 tabular-nums">{running.length}<span class="hidden @md:inline ml-1">running</span></span>
								{/if}
							</span>
						{/if}
						{#if elsewhere > 0}
							<span class="flex items-center gap-1 shrink-0 text-slate-500 dark:text-slate-400">
								<Icon name="lucide:server" class="w-3.5 h-3.5" />
								{#if elsewhere > 1}<span class="tabular-nums">{elsewhere}</span>{/if}
							</span>
						{/if}
						<Icon name="lucide:chevron-up" class="w-3.5 h-3.5 shrink-0 text-slate-500 transition-transform {backgroundTasksUi.open ? 'rotate-180' : ''}" />
					</button>
				{/if}
			</div>
		{:else}
			<button
				bind:this={tasksButton}
				type="button"
				class="group flex items-center gap-2 w-full min-h-9 px-4 text-left hover:bg-violet-500/5 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-violet-500"
				onclick={toggleTasks}
				aria-haspopup="dialog"
				aria-expanded={backgroundTasksUi.open}
				aria-label="Show tasks: {tasksLabel}"
				title={tasksLabel}
			>
				{#if failed > 0}
					<Icon name="lucide:circle-alert" class="w-4 h-4 mr-0.5 shrink-0 text-red-600 dark:text-red-400" />
					<span class="shrink-0 text-sm font-medium text-red-600 dark:text-red-400">{failed} failed</span>
					<code class="min-w-0 truncate font-mono text-xs text-slate-500 dark:text-slate-400">{failedTasks.map(nameOf).join(', ')}</code>
					{#if running.length > 0}
						<span class="shrink-0 text-xs text-slate-500 dark:text-slate-400">{running.length} running</span>
					{/if}
				{:else if single}
					<Icon name={taskIcon} class="w-4 h-4 mr-0.5 shrink-0" />
					<span class="min-w-0 truncate text-sm font-medium {single.kind === 'shell' && single.command ? 'font-mono' : ''}">{nameOf(single)}</span>
					<span class="shrink-0 text-xs tabular-nums text-slate-500 dark:text-slate-400">{formatDuration(serverNow - Date.parse(single.startedAt))}</span>
				{:else if running.length > 0}
					<Icon name={taskIcon} class="w-4 h-4 mr-0.5 shrink-0" />
					<span class="shrink-0 text-sm font-medium">{running.length} running</span>
					<span class="min-w-0 truncate font-mono text-xs text-slate-500 dark:text-slate-400">{running.map(nameOf).join(', ')}</span>
				{:else}
					<Icon name="lucide:server" class="w-4 h-4 mr-0.5 shrink-0" />
					<span class="min-w-0 truncate text-sm font-medium">{elsewhereLabel}</span>
				{/if}
				<span
					class="ml-auto flex items-center gap-0.5 shrink-0 text-xs text-slate-400 dark:text-slate-500 group-hover:text-violet-500 dark:group-hover:text-violet-400 transition-colors"
				>
					{#if elsewhere > 0 && (running.length > 0 || failed > 0)}
						<Icon name="lucide:server" class="w-3.5 h-3.5" />
						<span class="mr-1.5 tabular-nums">{elsewhere}</span>
					{/if}
					View
					<Icon name="lucide:chevron-up" class="w-3.5 h-3.5 transition-transform {backgroundTasksUi.open ? 'rotate-180' : ''}" />
				</span>
			</button>
		{/if}
	</div>
{/if}

<style>
	/* A glint crossing the text. At rest (reduced motion ends it at once) the
	   text is its plain colour. */
	.shimmer {
		background-image: linear-gradient(100deg, currentColor 42%, #8b5cf6 50%, currentColor 58%);
		background-size: 260% 100%;
		background-position: 100% 0;
		-webkit-background-clip: text;
		background-clip: text;
		-webkit-text-fill-color: transparent;
		animation: shimmer 2.6s linear infinite;
	}

	:global(.dark) .shimmer {
		background-image: linear-gradient(100deg, currentColor 42%, #a78bfa 50%, currentColor 58%);
	}

	@keyframes shimmer {
		from { background-position: 100% 0; }
		to { background-position: 0% 0; }
	}
</style>
