<!-- Settings → Models: every job a model does, one row each. -->
<script lang="ts">
	import { onMount } from 'svelte';
	import { freeModel, loadJobModels, MODEL_JOBS, saveJobModel } from '$frontend/stores/features/model-jobs.svelte';
	import { settings } from '$frontend/stores/features/settings.svelte';
	import { openSettingsModal } from '$frontend/stores/ui/settings-modal.svelte';
	import ModelJobRow from './ModelJobRow.svelte';

	onMount(async () => {
		await loadJobModels();
		// A first-time user starts with a model that works without an account.
		const free = freeModel();
		if (free && settings.selectedEngine === 'opencode' && !settings.selectedModelId) await saveJobModel('chat', free);
	});
</script>

<div class="py-1">
	<h3 class="mb-1.5 text-base font-bold text-slate-900 dark:text-slate-100">Models</h3>
	<p class="mb-4 text-sm text-slate-600 dark:text-slate-500">
		Which model does what. Accounts are in
		<button type="button" class="p-0 bg-transparent border-none font-medium text-violet-600 dark:text-violet-400 cursor-pointer hover:underline" onclick={() => openSettingsModal('engines')}>Agents</button>.
	</p>
	<div class="space-y-2.5">
		{#each MODEL_JOBS as info (info.id)}
			<ModelJobRow {info} />
		{/each}
	</div>
</div>
