<script lang="ts">
	/** One changed file in the Changes view. */
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import { getFileIcon } from '$frontend/utils/file-icon-mappings';
	import type { TurnFileChange } from '$frontend/utils/ai-change-index';
	import type { IconName } from '$shared/types/ui/icons';
	import { fileNameOf, pathTitle, rowHint, statusColor, statusLabel } from './change-labels';

	interface Props {
		file: TurnFileChange;
		selected: boolean;
		onPick: () => void;
	}

	const { file, selected, onPick }: Props = $props();

	const hint = $derived(rowHint(file));
</script>

<button
	type="button"
	onclick={onPick}
	data-row="file"
	data-selected={selected || undefined}
	title={pathTitle(file)}
	class="flex items-center gap-1.5 w-full min-w-0 px-2 py-1.5 pointer-coarse:py-2.5 rounded-lg border-none text-left cursor-pointer transition-colors {selected ? 'bg-violet-500/10' : 'bg-transparent hover:bg-slate-100 dark:hover:bg-slate-800/60'}"
>
	<Icon name={getFileIcon(fileNameOf(file.path)) as IconName} class="w-3.5 h-3.5 shrink-0" />
	<!-- One line high and wrapping: a folder without room for a few letters drops
	     to the second line, out of sight, instead of leaving a stray "…b". -->
	<span class="flex flex-1 flex-wrap gap-x-1.5 min-w-0 h-5 overflow-hidden text-sm leading-5">
		<span class="max-w-full shrink-0 truncate font-medium {selected ? 'text-violet-700 dark:text-violet-300' : 'text-slate-800 dark:text-slate-100'}">{fileNameOf(file.path)}</span>
		{#if hint}
			<span class="flex-1 basis-16 min-w-0 truncate text-left text-slate-400 dark:text-slate-500" dir="rtl">
				<!-- LTR isolate: a bare RTL run turns `.github/x` into `github/x.` -->
				<bdi dir="ltr">{hint}</bdi>
			</span>
		{/if}
	</span>
	{#if !file.isBinary}
		{#if file.insertions > 0}<span class="shrink-0 text-xs tabular-nums text-emerald-600 dark:text-emerald-400">+{file.insertions}</span>{/if}
		{#if file.deletions > 0}<span class="shrink-0 text-xs tabular-nums text-red-500">-{file.deletions}</span>{/if}
	{/if}
	<span class="shrink-0 w-3 text-center text-sm font-bold {statusColor(file.status)}">{statusLabel(file.status)}</span>
</button>
