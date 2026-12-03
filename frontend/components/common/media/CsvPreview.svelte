<!--
  CSV and TSV as a table — the first row as the header, the rest as rows —
  drawn from whatever the editor currently holds.
-->
<script lang="ts">
	import DataTable from '$frontend/components/common/display/DataTable.svelte';
	import { detectDelimiter, parseDelimited } from '$frontend/utils/csv';

	interface Props {
		content: string;
		fileName: string;
	}

	const { content, fileName }: Props = $props();

	const table = $derived.by(() => {
		const rows = parseDelimited(content, detectDelimiter(content, fileName));
		const [header = [], ...body] = rows;
		const width = Math.max(header.length, ...body.slice(0, 1000).map((row) => row.length));
		const columns = Array.from({ length: width }, (_, index) => header[index] ?? `Column ${index + 1}`);
		return { columns, rows: body };
	});
</script>

{#if table.columns.length === 0}
	<div class="flex items-center justify-center h-full text-xs text-slate-500">This file is empty.</div>
{:else}
	<div class="flex flex-col h-full">
		<div class="flex-1 min-h-0">
			<DataTable columns={table.columns} rows={table.rows} />
		</div>
		<div class="flex-shrink-0 px-3 py-1.5 border-t border-slate-200 dark:border-slate-800 text-xs text-slate-500 bg-white dark:bg-slate-950">
			{table.rows.length.toLocaleString()} {table.rows.length === 1 ? 'row' : 'rows'} · {table.columns.length} {table.columns.length === 1 ? 'column' : 'columns'}
		</div>
	</div>
{/if}
