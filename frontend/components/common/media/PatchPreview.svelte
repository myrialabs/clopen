<!--
  A diff or patch file read as the change it describes: each file it touches
  in the same Monaco diff the Git panel uses, side by side when there is
  room and inline when there isn't.
-->
<script lang="ts">
	import { rem } from '$frontend/utils/rem';
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import MonacoDiffEditor from '$frontend/components/common/editor/MonacoDiffEditor.svelte';
	import { detectLanguageFromFilename } from '$frontend/components/common/editor/monaco-languages';
	import { getFileIcon } from '$frontend/utils/file-icon-mappings';
	import { splitPatchFiles } from '$frontend/utils/patch-files';
	import { splitUnifiedPatch } from '$frontend/utils/unified-patch';

	interface Props {
		content: string;
	}

	const { content }: Props = $props();

	/** Below this width two columns are too narrow to read. */
	const SIDE_BY_SIDE_MIN_WIDTH = $derived(rem(55));

	const files = $derived(splitPatchFiles(content));
	let selected = $state(0);
	let width = $state(0);

	const active = $derived(files[Math.min(selected, files.length - 1)]);
	const sides = $derived(active ? splitUnifiedPatch(active.body) : null);
	const baseName = (path: string) => path.slice(path.lastIndexOf('/') + 1);
</script>

<div class="flex flex-col h-full bg-white dark:bg-slate-950" bind:clientWidth={width}>
	{#if !active || !sides || sides.isEmpty}
		<div class="flex flex-col items-center justify-center h-full gap-2 text-slate-500 text-xs">
			<Icon name="lucide:file-diff" class="w-8 h-8 opacity-40" />
			<span>No changes in this patch.</span>
		</div>
	{:else}
		{#if files.length > 1}
			<div class="flex items-center gap-1 px-2 h-9 border-b border-slate-200 dark:border-slate-800 overflow-x-auto flex-shrink-0">
				{#each files as file, index (index)}
					<button
						type="button"
						class="inline-flex items-center gap-1.5 h-7 px-2.5 rounded-md text-xs whitespace-nowrap transition-colors {index === selected
							? 'bg-violet-100 dark:bg-violet-900/40 text-violet-700 dark:text-violet-300'
							: 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'}"
						title={file.path}
						onclick={() => (selected = index)}
					>
						<Icon name={getFileIcon(baseName(file.path))} class="w-3.5 h-3.5" />
						{baseName(file.path)}
					</button>
				{/each}
			</div>
		{/if}
		<div class="flex-1 min-h-0 overflow-hidden">
			{#key `${selected}:${active.path}`}
				<MonacoDiffEditor
					original={sides.original}
					modified={sides.modified}
					originalLineNumbers={sides.originalLineNumbers}
					modifiedLineNumbers={sides.modifiedLineNumbers}
					language={detectLanguageFromFilename(active.path)}
					originalPath={`patch-original/${active.path}`}
					modifiedPath={`patch-modified/${active.path}`}
					readonly
					renderSideBySide={width >= SIDE_BY_SIDE_MIN_WIDTH}
				/>
			{/key}
		</div>
	{/if}
</div>
