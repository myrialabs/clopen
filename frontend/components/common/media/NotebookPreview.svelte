<!--
  A Jupyter notebook as its author sees it: Markdown cells rendered, code cells
  highlighted, and their saved outputs — text, images, HTML tables, errors.
  Nothing is executed; HTML outputs pass through the same sanitizer as
  Markdown.
-->
<script lang="ts">
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import Markdown from '$frontend/components/common/display/Markdown.svelte';

	interface Props {
		content: string;
	}

	const { content }: Props = $props();

	type MultilineText = string | string[];

	interface NotebookOutput {
		output_type: 'stream' | 'execute_result' | 'display_data' | 'error' | string;
		text?: MultilineText;
		data?: Record<string, MultilineText>;
		ename?: string;
		evalue?: string;
		traceback?: string[];
	}

	interface NotebookCell {
		cell_type: 'markdown' | 'code' | 'raw' | string;
		source: MultilineText;
		execution_count?: number | null;
		outputs?: NotebookOutput[];
	}

	interface Notebook {
		cells?: NotebookCell[];
		metadata?: {
			kernelspec?: { language?: string };
			language_info?: { name?: string };
		};
	}

	function joinText(text: MultilineText | undefined): string {
		if (!text) return '';
		return Array.isArray(text) ? text.join('') : text;
	}

	/** Tracebacks are coloured with ANSI escapes meant for a terminal. */
	function stripAnsi(text: string): string {
		return text.replace(/\u001b\[[0-9;]*[A-Za-z]/g, '');
	}

	const parsed = $derived.by<{ notebook: Notebook | null; error: boolean }>(() => {
		try {
			const value = JSON.parse(content) as Notebook;
			return { notebook: Array.isArray(value?.cells) ? value : null, error: !Array.isArray(value?.cells) };
		} catch {
			return { notebook: null, error: true };
		}
	});

	const language = $derived(
		parsed.notebook?.metadata?.language_info?.name ?? parsed.notebook?.metadata?.kernelspec?.language ?? 'python'
	);

	function fence(code: string, lang: string): string {
		const longest = Math.max(2, ...(code.match(/`+/g) ?? []).map((run) => run.length));
		const ticks = '`'.repeat(longest + 1);
		return `${ticks}${lang}\n${code}\n${ticks}`;
	}
</script>

{#snippet output(item: NotebookOutput)}
	{#if item.output_type === 'stream'}
		<pre class="m-0 text-xs font-mono whitespace-pre-wrap break-words text-slate-700 dark:text-slate-300">{joinText(item.text)}</pre>
	{:else if item.output_type === 'error'}
		<pre class="m-0 text-xs font-mono whitespace-pre-wrap break-words text-red-600 dark:text-red-400">{stripAnsi(
				item.traceback?.join('\n') || `${item.ename ?? 'Error'}: ${item.evalue ?? ''}`
			)}</pre>
	{:else if item.data}
		{#if item.data['image/png'] || item.data['image/jpeg'] || item.data['image/gif']}
			{@const mime = item.data['image/png'] ? 'image/png' : item.data['image/jpeg'] ? 'image/jpeg' : 'image/gif'}
			<img
				src="data:{mime};base64,{joinText(item.data[mime]).replace(/\s/g, '')}"
				alt="Cell output"
				class="max-w-full bg-white rounded"
			/>
		{:else if item.data['image/svg+xml']}
			<img
				src="data:image/svg+xml;charset=utf-8,{encodeURIComponent(joinText(item.data['image/svg+xml']))}"
				alt="Cell output"
				class="max-w-full bg-white rounded"
			/>
		{:else if item.data['text/html']}
			<Markdown variant="preview" content={joinText(item.data['text/html'])} class="notebook-html-output" />
		{:else if item.data['text/markdown']}
			<Markdown variant="preview" content={joinText(item.data['text/markdown'])} />
		{:else if item.data['text/plain']}
			<pre class="m-0 text-xs font-mono whitespace-pre-wrap break-words text-slate-700 dark:text-slate-300">{joinText(item.data['text/plain'])}</pre>
		{/if}
	{/if}
{/snippet}

{#if parsed.error || !parsed.notebook}
	<div class="flex flex-col items-center justify-center h-full gap-2 text-slate-500 text-xs">
		<Icon name="lucide:file-x" class="w-8 h-8 opacity-40" />
		<span>This notebook isn't valid JSON.</span>
	</div>
{:else}
	<div class="h-full overflow-auto bg-white dark:bg-slate-950">
		<div class="max-w-5xl mx-auto px-4 py-5 flex flex-col gap-3">
			{#each parsed.notebook.cells ?? [] as cell, index (index)}
				{#if cell.cell_type === 'markdown'}
					<div class="px-2">
						<Markdown variant="preview" content={joinText(cell.source)} />
					</div>
				{:else if cell.cell_type === 'code'}
					<div class="flex gap-2 min-w-0">
						<span class="w-10 flex-shrink-0 pt-2 text-right text-[11px] font-mono text-slate-400">
							[{cell.execution_count ?? ' '}]
						</span>
						<div class="flex-1 min-w-0 flex flex-col gap-2">
							<Markdown variant="preview" content={fence(joinText(cell.source), language)} class="notebook-code" />
							{#each cell.outputs ?? [] as item, outputIndex (outputIndex)}
								<div class="min-w-0 overflow-x-auto">
									{@render output(item)}
								</div>
							{/each}
						</div>
					</div>
				{:else}
					<pre class="m-0 px-2 text-xs font-mono whitespace-pre-wrap break-words text-slate-600 dark:text-slate-400">{joinText(cell.source)}</pre>
				{/if}
			{/each}
		</div>
	</div>
{/if}

<style>
	/* A code cell is just its block — no margin around it. */
	:global(.notebook-code) > :global(*) {
		margin-top: 0 !important;
		margin-bottom: 0 !important;
	}
</style>
