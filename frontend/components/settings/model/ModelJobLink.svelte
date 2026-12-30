<!--
  Which model a job uses, said where the job is (Git, Memory, the Library's
  editors), and a link to its row in Settings → Models, the one place it is picked.
-->
<script lang="ts">
	import { onMount } from 'svelte';
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import { jobInfo, jobModel, loadJobModels, type ModelJob } from '$frontend/stores/features/model-jobs.svelte';
	import { openModelsFor } from '$frontend/stores/ui/settings-modal.svelte';

	const { job }: { job: ModelJob } = $props();

	onMount(() => void loadJobModels());
</script>

<p class="flex flex-wrap items-center gap-x-1.5 text-sm text-slate-500 dark:text-slate-400">
	<span>Model:</span>
	<button
		type="button"
		class="inline-flex items-center gap-0.5 min-w-0 p-0 bg-transparent border-none text-sm font-medium text-violet-600 dark:text-violet-400 cursor-pointer hover:underline"
		onclick={() => openModelsFor(job)}
		title="Change it in Settings → Models → {jobInfo(job).label}"
	>
		<span class="truncate">{jobModel(job)?.modelName ?? 'Choose a model'}</span>
		<Icon name="lucide:chevron-right" class="w-3.5 h-3.5 shrink-0" />
	</button>
</p>
