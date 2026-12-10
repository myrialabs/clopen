<script lang="ts">
	import { appState } from '$frontend/stores/core/app.svelte';
	import { sessionState } from '$frontend/stores/core/sessions.svelte';
	import { projectState } from '$frontend/stores/core/projects.svelte';
	import { getSessionBackgroundTasks, getSessionEngineStatus } from '$frontend/stores/core/presence.svelte';
	import { messageQueueState } from '$frontend/stores/ui/message-queue.svelte';
	import { backgroundTasksUi, openBackgroundTasks, closeBackgroundTasks, visibleBackgroundTasks } from '$frontend/stores/ui/background-tasks.svelte';
	import { formatDuration } from '$frontend/utils/format';
	import { describeEngineActivity } from '$shared/utils/engine-status';
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import { fly } from 'svelte/transition';

	interface Props {
		visibleLoadingText: string;
		isWelcomeState: boolean;
	}

	const { visibleLoadingText, isWelcomeState }: Props = $props();

	let now = $state(Date.now());

	// What the AI has running — the command or agent the turn waits on, work its
	// engine runs in the background, a process it left running: say what runs
	// instead of a bare "generating", or nothing at all once the turn is over.
	// Opens the list, where each can be read and stopped.
	const allRunning = $derived(
		(sessionState.currentSession?.id
			? getSessionBackgroundTasks(sessionState.currentSession.id, projectState.currentProject?.id)
			: []
		).filter((task) => task.status === 'running')
	);
	// A quick command the turn waits on is not named until it has run a while.
	const runningTasks = $derived(visibleBackgroundTasks(allRunning, now));
	const singleTask = $derived(runningTasks.length === 1 ? runningTasks[0] : null);
	const queuedCount = $derived(messageQueueState.items.filter((item) => item.state === 'waiting').length);
	let backgroundPill = $state<HTMLButtonElement | null>(null);

	function toggleBackgroundTasks() {
		if (backgroundTasksUi.open) closeBackgroundTasks();
		else if (backgroundPill) openBackgroundTasks(backgroundPill);
	}

	// The engine is retrying a failed model request, or has gone quiet — say
	// which, with a live countdown / elapsed time, instead of a bare spinner.
	const engineStatus = $derived(
		sessionState.currentSession?.id
			? getSessionEngineStatus(sessionState.currentSession.id, projectState.currentProject?.id)
			: null
	);

	$effect(() => {
		// Ticks while anything runs: elapsed times, and a waiting command
		// becoming worth naming.
		if (!engineStatus && allRunning.length === 0) return;
		now = Date.now();
		const timer = setInterval(() => { now = Date.now(); }, 1000);
		return () => clearInterval(timer);
	});

	const engineStatusText = $derived(engineStatus ? describeEngineActivity(engineStatus, now) : '');
</script>

<!-- Also shown after the turn, while something the AI started still runs. -->
{#if appState.isLoading || runningTasks.length > 0}
	<!-- Anchored by its bottom edge so a status that wraps grows upward, away
	     from the composer, instead of being cut off in a narrow chat. -->
	<div
		class="absolute z-20 bottom-full {isWelcomeState ? 'mb-7' : 'mb-5'} left-0 right-0 px-2 flex justify-center pointer-events-none"
		transition:fly={{ y: 100, duration: 300 }}
	>
		{#if appState.isLoading && appState.isWaitingInput}
			<!-- Waiting for user input state -->
			<div class="flex items-center gap-2.5 px-4 py-2 bg-amber-50 dark:bg-amber-950 rounded-full border border-amber-200 dark:border-amber-900 shadow-sm">
				<Icon name="lucide:message-circle-question-mark" class="w-4 h-4 text-amber-600 dark:text-amber-400" />
				<span class="text-sm font-medium text-amber-700 dark:text-amber-300">
					Waiting for your input
				</span>
			</div>
		{:else if runningTasks.length > 0 && engineStatus?.kind !== 'retrying'}
			<!-- Work running in the background: what it is, and the way to see it -->
			<button
				bind:this={backgroundPill}
				type="button"
				class="pointer-events-auto flex items-center gap-2.5 pl-4 pr-3 py-2 max-w-full bg-slate-100 dark:bg-slate-800 hover:bg-slate-200/70 dark:hover:bg-slate-700 rounded-2xl border border-slate-300 dark:border-slate-600 shadow-sm text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500"
				onclick={toggleBackgroundTasks}
				aria-haspopup="dialog"
				aria-expanded={backgroundTasksUi.open}
			>
				<Icon
					name={singleTask?.kind === 'agent' ? 'lucide:bot' : singleTask?.kind === 'workflow' ? 'lucide:workflow' : 'lucide:square-terminal'}
					class="w-4 h-4 flex-shrink-0 text-slate-600 dark:text-slate-400"
				/>
				<span class="flex flex-col min-w-0">
					<span class="flex items-center gap-1 min-w-0 text-sm font-medium text-slate-700 dark:text-slate-300">
						{#if !singleTask}
							<span class="truncate">{runningTasks.length} background tasks running</span>
						{:else if singleTask.kind === 'shell' && singleTask.command}
							<code class="font-mono text-xs truncate min-w-0">{singleTask.command}</code>
							<span class="flex-shrink-0">running · {formatDuration(now - Date.parse(singleTask.startedAt))}</span>
						{:else}
							<span class="truncate min-w-0">{singleTask.title}</span>
							<span class="flex-shrink-0">· {formatDuration(now - Date.parse(singleTask.startedAt))}</span>
						{/if}
					</span>
					{#if queuedCount > 0}
						<span class="text-3xs text-slate-500 dark:text-slate-400 truncate">
							{queuedCount === 1 ? 'Your message joins' : 'Your messages join'} after this step
						</span>
					{/if}
				</span>
				<Icon name="lucide:chevron-up" class="w-3.5 h-3.5 flex-shrink-0 text-slate-500 transition-transform {backgroundTasksUi.open ? 'rotate-180' : ''}" />
			</button>
		{:else if engineStatus}
			<!-- The engine is retrying, or nothing has come from it for a while -->
			<div
				class="flex items-center gap-2.5 px-4 py-2 max-w-full rounded-2xl border shadow-sm {engineStatus.kind === 'retrying'
					? 'bg-amber-50 dark:bg-amber-950 border-amber-200 dark:border-amber-900'
					: 'bg-slate-100 dark:bg-slate-800 border-slate-300 dark:border-slate-600'}"
			>
				{#if engineStatus.kind === 'retrying'}
					<Icon name="lucide:refresh-cw" class="w-4 h-4 shrink-0 animate-spin text-amber-600 dark:text-amber-400" />
				{:else}
					<Icon name="lucide:hourglass" class="w-4 h-4 shrink-0 text-slate-600 dark:text-slate-400" />
				{/if}
				<!-- Wraps rather than truncates: the cause and the countdown are the point. -->
				<span class="min-w-0 text-sm font-medium break-words {engineStatus.kind === 'retrying'
					? 'text-amber-700 dark:text-amber-300'
					: 'text-slate-700 dark:text-slate-300'}">
					{engineStatusText}
				</span>
			</div>
		{:else}
			<!-- Normal loading state -->
			<div class="flex items-center gap-2.5 px-4 py-2 bg-slate-100 dark:bg-slate-800 rounded-full border border-slate-300 dark:border-slate-600 shadow-sm">
				<!-- Simple spinner -->
				<svg class="animate-spin h-4 w-4 text-slate-700 dark:text-slate-300" viewBox="0 0 24 24">
					<circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4" fill="none"></circle>
					<path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path>
				</svg>

				<!-- Text with typewriter effect -->
				<span class="text-sm font-medium text-slate-700 dark:text-slate-300">
					{visibleLoadingText}
				</span>
			</div>
		{/if}
	</div>
{/if}
