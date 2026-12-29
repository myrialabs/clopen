<!--
  One job a model does: what it is for and what it runs on; unfolded, the choice
  between the free model, the chat's model and one of its own.
-->
<script lang="ts">
	import { tick } from 'svelte';
	import { slide } from 'svelte/transition';
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import Tabs from '$frontend/components/common/display/Tabs.svelte';
	import { ENGINES } from '$shared/constants/engines';
	import type { EngineModel } from '$shared/types/unified';
	import { jobModel, jobSource, saveJobFallback, saveJobModel, toModelRef, type JobSource, type ModelJobInfo } from '$frontend/stores/features/model-jobs.svelte';
	import { settings } from '$frontend/stores/features/settings.svelte';
	import { settingsModalState } from '$frontend/stores/ui/settings-modal.svelte';
	import EngineModelPicker from './EngineModelPicker.svelte';

	const { info }: { info: ModelJobInfo } = $props();

	const SOURCES: Record<JobSource, string> = { free: 'Free', chat: 'Same as Chat', own: 'Pick a model' };
	const NOTES: Record<Exclude<JobSource, 'own'>, string> = {
		free: "OpenCode's free model. Needs no account, and what the job reads is sent to its provider.",
		chat: 'Follows the model picked for Chat above.'
	};

	let open = $state(false);
	/** "Pick a model" is on but nothing is picked yet, so nothing is saved either. */
	let choosing = $state(false);
	let error = $state('');
	let row = $state<HTMLElement>();

	const saved = $derived(jobSource(info.id));
	const shown = $derived<JobSource>(choosing ? 'own' : saved);
	const model = $derived(jobModel(info.id));
	const engine = $derived(ENGINES.find((entry) => entry.type === model?.engine));
	const tabs = $derived(info.sources.map((id) => ({ id, label: SOURCES[id] })));

	// Opened from a link on another page: this row, unfolded and in view.
	$effect(() => {
		if (settingsModalState.modelsFocus !== info.id) return;
		settingsModalState.modelsFocus = null;
		open = true;
		void tick().then(() => row?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }));
	});

	async function save(action: () => Promise<void>) {
		error = '';
		try {
			await action();
			choosing = false;
		} catch (e) {
			error = e instanceof Error ? e.message : String(e);
		}
	}

	function chooseSource(source: JobSource) {
		error = '';
		if (source === 'own') choosing = true;
		else if (source === saved) choosing = false;
		else void save(() => saveJobFallback(info.id, source));
	}

	const pick = (picked: EngineModel) => save(() => saveJobModel(info.id, toModelRef(picked)));
</script>

<div bind:this={row} class="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/60 scroll-mt-4">
	<button
		type="button"
		class="flex items-center gap-3 w-full px-4 py-3 text-left bg-transparent border-none rounded-xl cursor-pointer"
		onclick={() => (open = !open)}
		aria-expanded={open}
	>
		<span class="flex-1 min-w-0">
			<span class="block text-sm font-semibold text-slate-900 dark:text-slate-100">{info.label}</span>
			<span class="block mt-0.5 text-xs text-slate-500 dark:text-slate-400">{info.description}</span>
			<span class="flex flex-wrap items-center gap-x-2 gap-y-1 mt-2 text-sm text-slate-700 dark:text-slate-300">
				{#if engine}
					<span class="flex dark:hidden items-center justify-center w-4 h-4 shrink-0 [&>svg]:w-full [&>svg]:h-full">{@html engine.icon.light}</span>
					<span class="hidden dark:flex items-center justify-center w-4 h-4 shrink-0 [&>svg]:w-full [&>svg]:h-full">{@html engine.icon.dark}</span>
				{/if}
				<span class="min-w-0 truncate font-medium">{model?.modelName ?? (saved === 'own' ? 'No model picked' : 'Loading…')}</span>
				{#if saved !== 'own'}
					<span class="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-2xs text-slate-500 dark:text-slate-400">{SOURCES[saved]}</span>
				{/if}
			</span>
		</span>
		<Icon name="lucide:chevron-down" class="w-4 h-4 shrink-0 text-slate-400 transition-transform {open ? 'rotate-180' : ''}" />
	</button>

	{#if open}
		<div class="px-4 pt-3 pb-4 space-y-4 border-t border-slate-200 dark:border-slate-800" transition:slide={{ duration: 180 }}>
			<Tabs {tabs} active={shown} onChange={chooseSource} label="Model for {info.label}" />
			{#if error}
				<p class="px-3 py-2 rounded-lg bg-red-50 dark:bg-red-900/20 text-sm text-red-600 dark:text-red-400" role="alert">{error}</p>
			{/if}
			{#if shown === 'own'}
				<EngineModelPicker engine={model?.engine ?? settings.selectedEngine} model={model?.modelId ?? ''} onPick={pick} />
			{:else}
				<p class="text-sm text-slate-500 dark:text-slate-400">{NOTES[shown]}</p>
			{/if}
		</div>
	{/if}
</div>
