<!--
	The models of a custom provider: ID, alias, limits, visibility and pin, with a
	button that asks the provider for its list. The limits
	sit under the ID, and the alias takes a line of its own when space runs out.
-->
<script lang="ts">
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import ws from '$frontend/utils/ws';
	import { settings, togglePinnedModel } from '$frontend/stores/features/settings.svelte';
	import { mergeFetchedModels, newModelRow, type ProviderModelRow } from '$frontend/utils/provider-model-rows';
	import { DEFAULT_MODEL_CONTEXT, DEFAULT_MODEL_OUTPUT } from '$shared/constants/model-limits';

	interface Props {
		rows: ProviderModelRow[];
		baseUrl: string;
		/** The key typed in the form, for a provider that is not saved yet. */
		apiKey?: string;
		/** A saved provider, signed in with its active account. */
		providerId?: number;
		/** Ask for the list right away when there are no rows. */
		autoFetch?: boolean;
	}

	let { rows = $bindable(), baseUrl, apiKey, providerId, autoFetch = false }: Props = $props();

	let fetching = $state(false);
	let fetchError = $state('');
	let dragIndex = $state<number | null>(null);

	async function fetchModels() {
		if (fetching || !baseUrl.trim()) return;
		fetching = true;
		fetchError = '';
		try {
			const { models } = await ws.http('engine:opencode-provider-fetch-models', {
				apiUrl: baseUrl.trim(),
				...(providerId !== undefined ? { id: providerId } : { apiKey })
			});
			rows = mergeFetchedModels(rows, models);
		} catch (error) {
			fetchError = error instanceof Error ? error.message : 'The server could not be reached.';
		} finally {
			fetching = false;
		}
	}

	function dropOn(index: number) {
		if (dragIndex !== null && dragIndex !== index) {
			const next = [...rows];
			const [moved] = next.splice(dragIndex, 1);
			next.splice(index, 0, moved);
			rows = next;
		}
		dragIndex = null;
	}

	// Once, when the form opens.
	let opened = false;
	$effect(() => {
		if (opened) return;
		opened = true;
		if (autoFetch && rows.length === 0) void fetchModels();
	});
</script>

<div>
	<div class="flex flex-wrap items-center justify-between gap-2 mb-1.5">
		<span class="text-xs font-medium text-slate-700 dark:text-slate-300">Models</span>
		<div class="flex items-center gap-2">
			<button type="button" class="flex items-center gap-1 text-2xs font-medium px-2 py-1 rounded-md border border-violet-300 dark:border-violet-700/60 text-violet-600 dark:text-violet-400 hover:bg-violet-50 dark:hover:bg-violet-900/20 transition-colors disabled:opacity-50" onclick={fetchModels} disabled={fetching || !baseUrl.trim()}>
				<Icon name={fetching ? 'lucide:loader' : 'lucide:refresh-cw'} class="w-3 h-3 {fetching ? 'animate-spin' : ''}" />
				{fetching ? 'Fetching...' : 'Fetch models'}
			</button>
			<button type="button" class="flex items-center gap-1 text-2xs font-medium px-2 py-1 rounded-md text-violet-600 dark:text-violet-400 hover:bg-violet-50 dark:hover:bg-violet-900/20 transition-colors" onclick={() => { rows = [...rows, newModelRow()]; }}>
				<Icon name="lucide:plus" class="w-3 h-3" />Add row
			</button>
		</div>
	</div>

	{#if fetchError}
		<div class="flex items-start gap-2 p-2 mb-1.5 rounded-lg bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800/50" role="alert">
			<Icon name="lucide:circle-alert" class="w-4 h-4 shrink-0 text-red-600 dark:text-red-400" />
			<span class="text-xs text-red-700 dark:text-red-300">Could not fetch models. {fetchError}</span>
		</div>
	{/if}

	<div class="max-h-72 overflow-y-auto p-0.5 space-y-3">
		{#each rows as row, i (i)}
			<div
				role="listitem"
				draggable="true"
				class="flex flex-wrap items-center gap-2 {dragIndex === i ? 'opacity-50' : row.hidden ? 'opacity-40' : ''}"
				ondragstart={(e) => { dragIndex = i; if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move'; }}
				ondragover={(e) => e.preventDefault()}
				ondrop={(e) => { e.preventDefault(); dropOn(i); }}
				ondragend={() => { dragIndex = null; }}
			>
				<div class="flex flex-1 items-center gap-2 min-w-0">
					<Icon name="lucide:grip-vertical" class="w-3.5 h-3.5 text-slate-400 cursor-grab active:cursor-grabbing shrink-0" />
					<input type="text" bind:value={row.code} placeholder="model-id" aria-label="Model ID" class="field" />
				</div>
				<div class="order-last flex flex-wrap gap-2 w-full pl-5.5">
					<label class="grow-[999] basis-32 min-w-0">
						<span class="block mb-0.5 text-2xs text-slate-500 dark:text-slate-400">Alias</span>
						<input type="text" bind:value={row.alias} placeholder="Optional" aria-label="Alias" class="field" />
					</label>
					<label class="grow basis-24 min-w-0" title="Context limit, in tokens">
						<span class="block mb-0.5 text-2xs text-slate-500 dark:text-slate-400">Context</span>
						<input type="number" min="1" bind:value={row.context} placeholder={String(DEFAULT_MODEL_CONTEXT)} aria-label="Context limit, in tokens" class="field" />
					</label>
					<label class="grow basis-24 min-w-0" title="Output limit, in tokens">
						<span class="block mb-0.5 text-2xs text-slate-500 dark:text-slate-400">Max output</span>
						<input type="number" min="1" bind:value={row.output} placeholder={String(DEFAULT_MODEL_OUTPUT)} aria-label="Output limit, in tokens" class="field" />
					</label>
				</div>
				<div class="flex justify-between w-18 shrink-0">
					<button type="button" class="flex p-1 rounded-md text-slate-400 hover:text-amber-600 hover:bg-amber-50 dark:hover:bg-amber-900/20 transition-colors" onclick={() => { row.hidden = !row.hidden; }} title={row.hidden ? 'Show' : 'Hide'} aria-label={row.hidden ? 'Show model' : 'Hide model'}>
						<Icon name={row.hidden ? 'lucide:eye-off' : 'lucide:eye'} class="w-3.5 h-3.5" />
					</button>
					<button type="button" class="flex p-1 rounded-md {settings.pinnedModels?.includes(row.code) ? 'text-amber-500 hover:text-amber-600' : 'text-slate-400 hover:text-amber-600'} hover:bg-amber-50 dark:hover:bg-amber-900/20 transition-colors" onclick={() => togglePinnedModel(row.code)} title={settings.pinnedModels?.includes(row.code) ? 'Unpin' : 'Pin'} aria-label={settings.pinnedModels?.includes(row.code) ? 'Unpin model' : 'Pin model'}>
						<Icon name={settings.pinnedModels?.includes(row.code) ? 'lucide:pin-off' : 'lucide:pin'} class="w-3.5 h-3.5" />
					</button>
					<button type="button" class="flex p-1 rounded-md text-slate-400 hover:text-red-600 hover:bg-red-50 dark:hover:bg-red-900/20 transition-colors" onclick={() => { rows = rows.filter((_, index) => index !== i); }} title="Remove model" aria-label="Remove model">
						<Icon name="lucide:x" class="w-3.5 h-3.5" />
					</button>
				</div>
			</div>
		{/each}
		{#if rows.length === 0 && !fetching}
			<p class="text-xs text-slate-400 italic text-center py-2">No models. Click <strong>Add row</strong> or <strong>Fetch models</strong>.</p>
		{/if}
	</div>
</div>
