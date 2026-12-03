<!--
  A SQLite file on the server's disk: its tables and views, and the first
  rows of the one picked, read on the server without changing the file. The
  DB Client takes over for anything more.
-->
<script lang="ts">
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import LoadingSpinner from '$frontend/components/common/feedback/LoadingSpinner.svelte';
	import DataTable from '$frontend/components/common/display/DataTable.svelte';
	import OpenInDbClient from './OpenInDbClient.svelte';
	import ws from '$frontend/utils/ws';
	import { debug } from '$shared/utils/logger';

	interface Props {
		fileName: string;
		filePath: string;
		/** Called when the file isn't a database the server can open. */
		onFailed?: () => void;
	}

	const { fileName, filePath, onFailed }: Props = $props();

	interface Preview {
		objects: { name: string; type: 'table' | 'view' }[];
		object: string | null;
		columns: string[];
		rows: (string | number | null)[][];
		rowCount: number | null;
	}

	let preview = $state<Preview | null>(null);
	let selected = $state<string | undefined>(undefined);
	let isLoading = $state(true);
	let generation = 0;

	$effect(() => {
		const path = filePath;
		const object = selected;
		const current = ++generation;
		isLoading = true;
		ws.http('files:sqlite-preview', { path, object })
			.then((result) => {
				if (current === generation) preview = result;
			})
			.catch((error) => {
				if (current !== generation) return;
				debug.error('file', `Failed to read ${path} as SQLite:`, error);
				onFailed?.();
			})
			.finally(() => {
				if (current === generation) isLoading = false;
			});
	});

	const summary = $derived.by(() => {
		if (!preview?.object) return '';
		const shown = preview.rows.length;
		if (preview.rowCount === null) return `First ${shown.toLocaleString()} rows`;
		if (preview.rowCount > shown) return `First ${shown.toLocaleString()} of ${preview.rowCount.toLocaleString()} rows`;
		return `${shown.toLocaleString()} ${shown === 1 ? 'row' : 'rows'}`;
	});
</script>

<div class="flex flex-col h-full bg-white dark:bg-slate-950">
	{#if preview && preview.objects.length > 0}
		<div class="flex items-center gap-1 px-2 h-9 border-b border-slate-200 dark:border-slate-800 overflow-x-auto flex-shrink-0">
			{#each preview.objects as object (object.name)}
				<button
					type="button"
					class="inline-flex items-center gap-1.5 h-7 px-2.5 rounded-md text-xs whitespace-nowrap transition-colors {object.name === preview.object
						? 'bg-violet-100 dark:bg-violet-900/40 text-violet-700 dark:text-violet-300'
						: 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'}"
					onclick={() => (selected = object.name)}
				>
					<Icon name={object.type === 'view' ? 'lucide:eye' : 'lucide:table'} class="w-3.5 h-3.5" />
					{object.name}
				</button>
			{/each}
		</div>
	{/if}
	<div class="relative flex-1 min-h-0">
		{#if preview?.object}
			<DataTable columns={preview.columns} rows={preview.rows} />
		{:else if preview}
			<div class="flex items-center justify-center h-full text-xs text-slate-500">This database has no tables.</div>
		{/if}
		{#if isLoading}
			<div class="absolute inset-0 flex items-center justify-center bg-white/60 dark:bg-slate-950/60">
				<LoadingSpinner size="lg" />
			</div>
		{/if}
	</div>
	<div class="flex-shrink-0 flex items-center gap-2 px-3 py-1.5 border-t border-slate-200 dark:border-slate-800">
		<span class="min-w-0 flex-1 text-xs text-slate-500 truncate">{summary}</span>
		<OpenInDbClient {fileName} {filePath} />
	</div>
</div>
