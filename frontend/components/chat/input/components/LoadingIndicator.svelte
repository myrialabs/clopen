<script lang="ts">
	import { appState } from '$frontend/stores/core/app.svelte';
	import { sessionState } from '$frontend/stores/core/sessions.svelte';
	import { projectState } from '$frontend/stores/core/projects.svelte';
	import { getSessionBackgroundWait, getSessionEngineStatus } from '$frontend/stores/core/presence.svelte';
	import { describeEngineActivity } from '$shared/utils/engine-status';
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import { fly } from 'svelte/transition';

	interface Props {
		visibleLoadingText: string;
		isWelcomeState: boolean;
	}

	const { visibleLoadingText, isWelcomeState }: Props = $props();

	// The turn has ended and the engine continues by itself once its background
	// work finishes — say so instead of showing it as still generating.
	const backgroundWait = $derived(
		sessionState.currentSession?.id
			? getSessionBackgroundWait(sessionState.currentSession.id, projectState.currentProject?.id)
			: 0
	);

	// The engine is retrying a failed model request, or has gone quiet — say
	// which, with a live countdown / elapsed time, instead of a bare spinner.
	const engineStatus = $derived(
		sessionState.currentSession?.id
			? getSessionEngineStatus(sessionState.currentSession.id, projectState.currentProject?.id)
			: null
	);

	let now = $state(Date.now());

	$effect(() => {
		if (!engineStatus) return;
		now = Date.now();
		const timer = setInterval(() => { now = Date.now(); }, 1000);
		return () => clearInterval(timer);
	});

	const engineStatusText = $derived(engineStatus ? describeEngineActivity(engineStatus, now) : '');
</script>

{#if appState.isLoading}
	<!-- Anchored by its bottom edge so a status that wraps grows upward, away
	     from the composer, instead of being cut off in a narrow chat. -->
	<div
		class="absolute z-20 bottom-full {isWelcomeState ? 'mb-7' : 'mb-5'} left-0 right-0 px-2 flex justify-center pointer-events-none"
		transition:fly={{ y: 100, duration: 300 }}
	>
		{#if appState.isWaitingInput}
			<!-- Waiting for user input state -->
			<div class="flex items-center gap-2.5 px-4 py-2 bg-amber-50 dark:bg-amber-950 rounded-full border border-amber-200 dark:border-amber-900 shadow-sm">
				<Icon name="lucide:message-circle-question-mark" class="w-4 h-4 text-amber-600 dark:text-amber-400" />
				<span class="text-sm font-medium text-amber-700 dark:text-amber-300">
					Waiting for your input...
				</span>
			</div>
		{:else if backgroundWait > 0}
			<!-- Between turns: waiting for background work the engine started -->
			<div class="flex items-center gap-2.5 px-4 py-2 bg-slate-100 dark:bg-slate-800 rounded-full border border-slate-300 dark:border-slate-600 shadow-sm">
				<Icon name="lucide:hourglass" class="w-4 h-4 text-slate-600 dark:text-slate-400" />
				<span class="text-sm font-medium text-slate-700 dark:text-slate-300">
					Waiting for {backgroundWait === 1 ? 'a background task' : `${backgroundWait} background tasks`}...
				</span>
			</div>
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
				<span class="text-sm font-medium text-slate-700 dark:text-slate-300 capitalize">
					{visibleLoadingText}
				</span>
			</div>
		{/if}
	</div>
{/if}
