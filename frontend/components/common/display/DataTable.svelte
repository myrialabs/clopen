<!--
  A read-only grid of rows — a CSV file, a SQLite table. Only the rows in
  view are drawn, so a file of a hundred thousand lines scrolls as easily as
  ten; columns are sized from their content and the header stays put.
-->
<script lang="ts">
	import { rem } from '$frontend/utils/rem';
	interface Props {
		columns: string[];
		rows: (string | number | null)[][];
		/** Number the rows in a gutter, as a spreadsheet would. */
		rowNumbers?: boolean;
	}

	const { columns, rows, rowNumbers = true }: Props = $props();

	const ROW_HEIGHT = $derived(rem(2));
	const OVERSCAN = 12;
	const CHAR_WIDTH = $derived(rem(0.55));

	let viewport = $state<HTMLDivElement | null>(null);
	let scrollTop = $state(0);
	let viewportHeight = $state(0);

	/** Widths from the header and a sample of rows — wide enough to read, never unbounded. */
	const widths = $derived(
		columns.map((column, index) => {
			let longest = column.length;
			for (let row = 0; row < Math.min(rows.length, 300); row++) {
				const value = rows[row][index];
				if (value !== null && value !== undefined) longest = Math.max(longest, String(value).length);
			}
			return Math.min(rem(24.5), Math.max(rem(5), longest * CHAR_WIDTH + rem(1.5)));
		})
	);
	const gutterWidth = $derived(rowNumbers ? Math.max(rem(3), String(rows.length).length * CHAR_WIDTH + rem(1.5)) : 0);
	const template = $derived(`${rowNumbers ? `${gutterWidth}px ` : ''}${widths.map((width) => `${width}px`).join(' ')}`);
	const totalWidth = $derived(gutterWidth + widths.reduce((sum, width) => sum + width, 0));

	const first = $derived(Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - OVERSCAN));
	const last = $derived(Math.min(rows.length, Math.ceil((scrollTop + viewportHeight) / ROW_HEIGHT) + OVERSCAN));
	const visible = $derived(rows.slice(first, last));

	$effect(() => {
		const element = viewport;
		if (!element) return;
		const observer = new ResizeObserver(() => (viewportHeight = element.clientHeight));
		observer.observe(element);
		viewportHeight = element.clientHeight;
		return () => observer.disconnect();
	});
</script>

<div
	bind:this={viewport}
	class="h-full overflow-auto bg-white dark:bg-slate-950 text-xs"
	onscroll={(event) => (scrollTop = event.currentTarget.scrollTop)}
>
	<div style="width: {totalWidth}px; min-width: 100%">
		<div
			class="sticky top-0 z-10 grid bg-slate-50 dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800 font-semibold text-slate-700 dark:text-slate-200"
			style="grid-template-columns: {template}; height: {ROW_HEIGHT}px"
		>
			{#if rowNumbers}<div class="sticky left-0 bg-slate-50 dark:bg-slate-900 border-r border-slate-200 dark:border-slate-800"></div>{/if}
			{#each columns as column, index (index)}
				<div class="px-2 flex items-center truncate border-r border-slate-200 dark:border-slate-800" title={column}>{column}</div>
			{/each}
		</div>
		<div class="relative" style="height: {rows.length * ROW_HEIGHT}px">
			{#each visible as row, offset (first + offset)}
				<div
					class="absolute left-0 right-0 grid border-b border-slate-100 dark:border-slate-900 text-slate-800 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-900/60"
					style="grid-template-columns: {template}; height: {ROW_HEIGHT}px; top: {(first + offset) * ROW_HEIGHT}px"
				>
					{#if rowNumbers}
						<div class="sticky left-0 px-2 flex items-center justify-end tabular-nums text-slate-400 bg-white dark:bg-slate-950 border-r border-slate-200 dark:border-slate-800">
							{first + offset + 1}
						</div>
					{/if}
					{#each columns as _column, index (index)}
						{@const value = row[index]}
						<div
							class="px-2 flex items-center truncate border-r border-slate-100 dark:border-slate-900 {typeof value === 'number' ? 'justify-end tabular-nums' : ''}"
							title={value === null || value === undefined ? '' : String(value)}
						>
							{#if value === null || value === undefined}<span class="text-slate-400 italic">null</span>{:else}{value}{/if}
						</div>
					{/each}
				</div>
			{/each}
		</div>
	</div>
</div>
