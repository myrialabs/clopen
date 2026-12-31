<!--
  The restore dialog — one for every way into a restore (see restore-flow.ts).

  It lists what goes back: the files the AI changed in the messages being left,
  each with its line counts. A file that has been committed or built on since is
  listed too, unticked, with the reason — so nothing is undone unnamed, and
  nothing that stays needs reading. The user's own files and another chat's work
  are neither touched nor shown.

  The timeline also offers the files deleted outside the chat since, because
  going back to a point is where one looks for a lost file.

  A row opens its comparison on demand, so the dialog never reads hundreds of
  files to open.
-->
<script lang="ts">
	import SearchField from '$frontend/components/common/form/SearchField.svelte';
	import Modal from '$frontend/components/common/overlay/Modal.svelte';
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import PathLabel from '$frontend/components/git/PathLabel.svelte';
	import DiffBlock from '$frontend/components/chat/tools/variants/classic/components/DiffBlock.svelte';
	import { restoreDialog, answerRestore, type RestoreKind } from '$frontend/stores/ui/restore-dialog.svelte';
	import { snapshotService, type RestoreFileCompare } from '$frontend/services/snapshot/snapshot.service';
	import { hasPrivateKey, hasSecrets, maskSecretText } from '$frontend/components/files/secret-mask';
	import { RESTORE_STATES, type RestoreItem, type RestoreState } from '$shared/types/restore';

	/** Files shown before "Show more". */
	const PAGE = 50;
	/** A list this long gets a search box. */
	const SEARCH_FROM = 15;

	const WORDS: Record<RestoreKind, { title: string; body: string; confirm: string }> = {
		restore: { title: 'Restore to this point?', body: 'The chat goes back to this message.', confirm: 'Restore' },
		undo: { title: 'Undo this message?', body: 'This message and everything after it will be removed.', confirm: 'Undo' },
		edit: { title: 'Send the edited message?', body: 'It replaces this message and everything after it.', confirm: 'Send' }
	};

	/** Why a file stays unless ticked. */
	const REASON: Record<Exclude<RestoreState, 'ready'>, string> = {
		committed: 'Already committed',
		changed: 'Changed since',
		unsure: 'Maybe not by this chat',
		unavailable: "Can't be put back"
	};

	/** The same, for a whole group of a list too long to show. */
	const GROUP_LABEL: Record<RestoreState, string> = {
		ready: 'Changed by the AI',
		committed: 'Already committed',
		changed: 'Changed since by you or another chat',
		unsure: 'Maybe not changed by this chat',
		unavailable: "Can't be put back"
	};

	const UNCOVERED_LABEL = { added: 'Added by the AI', edited: 'Edited by the AI', deleted: 'Deleted by the AI' } as const;

	/** One line of the list, whichever kind it is. */
	interface Row {
		path: string;
		targetHash: string;
		checked: boolean;
		item: RestoreItem | null;
	}

	const request = $derived(restoreDialog.request);
	const words = $derived(WORDS[request?.kind ?? 'restore']);
	const preview = $derived(request?.preview ?? null);
	const tooMany = $derived(preview?.tooMany ?? false);
	const uncovered = $derived(preview?.uncovered ?? []);
	const aiRows = $derived<Row[]>(
		(preview?.items ?? [])
			.map((item) => ({ path: item.path, targetHash: item.targetHash, checked: item.checked, item }))
			// What goes back first; the exceptions after it.
			.sort((a, b) => Number(b.checked) - Number(a.checked))
	);
	const deletedRows = $derived<Row[]>(
		(preview?.deleted ?? []).map((file) => ({ path: file.path, targetHash: file.targetHash, checked: file.checked, item: null }))
	);
	const groups = $derived(tooMany ? RESTORE_STATES.filter((state) => (preview?.counts[state] ?? 0) > 0) : []);
	const hasList = $derived(aiRows.length + deletedRows.length + groups.length + uncovered.length > 0);

	let selected = $state<Set<string>>(new Set());
	let groupAnswers = $state<Partial<Record<RestoreState, boolean>>>({});
	let query = $state('');
	let shown = $state({ ai: PAGE, deleted: PAGE });
	let comparing = $state<string | null>(null);
	let compares = $state<Record<string, { loading: boolean; data?: RestoreFileCompare; error?: string }>>({});

	// A new question starts from its own defaults.
	let shownPreview: typeof preview = null;
	$effect(() => {
		if (preview === shownPreview) return;
		shownPreview = preview;
		selected = new Set([...aiRows, ...deletedRows].filter((row) => row.checked).map((row) => row.path));
		groupAnswers = {};
		query = '';
		shown = { ai: PAGE, deleted: PAGE };
		comparing = null;
		compares = {};
	});

	const tickable = (row: Row) => row.item?.state !== 'unavailable';
	const matching = (rows: Row[]) => {
		const needle = query.trim().toLowerCase();
		return needle ? rows.filter((row) => row.path.toLowerCase().includes(needle)) : rows;
	};
	const countOf = (rows: Row[]) => rows.filter((row) => selected.has(row.path)).length;

	type Tick = 'all' | 'some' | 'none';
	function tickOf(rows: Row[]): Tick {
		const able = rows.filter(tickable);
		const count = countOf(able);
		return count === 0 ? 'none' : count === able.length ? 'all' : 'some';
	}

	/** Some or none ticks all; all ticks none — the way a file manager's header box works. */
	function toggleAll(rows: Row[]) {
		const next = new Set(selected);
		const on = tickOf(rows) !== 'all';
		for (const row of rows.filter(tickable)) {
			if (on) next.add(row.path);
			else next.delete(row.path);
		}
		selected = next;
	}

	function toggle(row: Row) {
		if (!tickable(row)) return;
		const next = new Set(selected);
		if (next.has(row.path)) next.delete(row.path);
		else next.add(row.path);
		selected = next;
	}

	const groupOn = (state: RestoreState) => groupAnswers[state] ?? state === 'ready';

	/** What the restore does to the file. It follows the checkbox, so a tick never needs guessing. */
	function outcomeOf(row: Row, on: boolean): string {
		if (!row.item) return on ? 'Bring back' : 'Stays deleted';
		if (!on) return row.item.state === 'ready' ? 'Kept' : `${REASON[row.item.state]}, kept`;
		if (row.item.effect === 'remove') return 'Will be removed';
		return row.item.effect === 'bring-back' ? 'Comes back' : '';
	}

	async function toggleCompare(row: Row) {
		if (comparing === row.path) {
			comparing = null;
			return;
		}
		comparing = row.path;
		if (compares[row.path]?.data || compares[row.path]?.loading || !request) return;
		compares = { ...compares, [row.path]: { loading: true } };
		try {
			const data = await snapshotService.readRestoreFile(request.sessionId, row.path, row.targetHash);
			compares = { ...compares, [row.path]: { loading: false, data } };
		} catch (error) {
			compares = { ...compares, [row.path]: { loading: false, error: error instanceof Error ? error.message : 'Could not read the file' } };
		}
	}

	/** Dotenv values and key bodies stay covered here too. */
	function covered(path: string, text: string | null): string {
		if (!text) return '';
		return hasSecrets(path, text) ? maskSecretText(path, text, hasPrivateKey(text)) : text;
	}

	function cancel() {
		answerRestore(null);
	}

	function confirm() {
		answerRestore(tooMany
			? { groups: Object.fromEntries(groups.map((state) => [state, groupOn(state)])) }
			: { paths: [...selected] });
	}
</script>

{#snippet tick(state: Tick)}
	<span
		class="shrink-0 w-5 h-5 rounded border-2 flex items-center justify-center transition-colors
			{state === 'none'
				? 'border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-800'
				: 'border-violet-600 bg-violet-600'}"
		aria-hidden="true"
	>
		{#if state === 'all'}
			<Icon name="lucide:check" class="w-3.5 h-3.5 text-white" />
		{:else if state === 'some'}
			<Icon name="lucide:minus" class="w-3.5 h-3.5 text-white" />
		{/if}
	</span>
{/snippet}

{#snippet fileRow(row: Row)}
	{@const compare = compares[row.path]}
	{@const on = selected.has(row.path)}
	{@const outcome = outcomeOf(row, on)}
	<div class="border-b last:border-b-0 border-slate-100 dark:border-slate-800">
		<div class="flex items-center gap-1">
			<button
				type="button"
				role="checkbox"
				aria-checked={on}
				disabled={!tickable(row)}
				onclick={() => toggle(row)}
				class="flex-1 min-w-0 flex items-center gap-3 px-2 min-h-11 md:min-h-9 rounded-md text-left enabled:hover:bg-slate-50 dark:enabled:hover:bg-slate-800/60"
			>
				<span class={tickable(row) ? 'contents' : 'opacity-40'}>{@render tick(on ? 'all' : 'none')}</span>
				<span class="min-w-0 flex-1 flex flex-col gap-0.5 py-1.5 md:flex-row md:items-center md:gap-3 md:py-0">
					<PathLabel path={row.path} nameClass="font-medium {on ? 'text-slate-800 dark:text-slate-200' : 'text-slate-500 dark:text-slate-400'}" />
					<span class="shrink-0 flex items-center gap-2 text-xs">
						{#if outcome}
							<span class="text-slate-500 dark:text-slate-400">{outcome}</span>
						{/if}
						{#if on && row.item && row.item.insertions !== null}
							<span class="tabular-nums text-emerald-600 dark:text-emerald-400">+{row.item.insertions}</span>
							<span class="tabular-nums text-red-500">-{row.item.deletions}</span>
						{/if}
					</span>
				</span>
			</button>
			<button
				type="button"
				onclick={() => toggleCompare(row)}
				aria-expanded={comparing === row.path}
				aria-label={comparing === row.path ? 'Hide the comparison' : 'Compare with this point'}
				title={comparing === row.path ? 'Hide the comparison' : 'Compare with this point'}
				class="shrink-0 w-11 h-11 md:w-8 md:h-8 flex items-center justify-center rounded-md text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800"
			>
				<Icon name={comparing === row.path ? 'lucide:chevron-up' : 'lucide:chevron-down'} class="w-4 h-4" />
			</button>
		</div>
		{#if comparing === row.path}
			<div class="px-2 pb-3">
				{#if !compare || compare.loading}
					<div class="flex justify-center py-4">
						<Icon name="lucide:loader-circle" class="w-4 h-4 animate-spin text-slate-400" />
					</div>
				{:else if compare.error}
					<p class="text-xs text-slate-500 dark:text-slate-400">{compare.error}</p>
				{:else if compare.data?.binary}
					<p class="text-xs text-slate-500 dark:text-slate-400">A binary file — there is no text to compare.</p>
				{:else if compare.data?.tooLarge}
					<p class="text-xs text-slate-500 dark:text-slate-400">Too large to compare here.</p>
				{:else if compare.data}
					<div class="flex items-center gap-3 mb-1.5 text-3xs text-slate-500 dark:text-slate-400">
						<span class="flex items-center gap-1"><span class="inline-block w-2 h-2 rounded-sm bg-red-400"></span>At this point</span>
						<span class="flex items-center gap-1"><span class="inline-block w-2 h-2 rounded-sm bg-green-400"></span>Now</span>
					</div>
					<DiffBlock oldString={covered(row.path, compare.data.before)} newString={covered(row.path, compare.data.after)} />
				{/if}
			</div>
		{/if}
	</div>
{/snippet}

{#snippet fileList(title: string, rows: Row[], key: 'ai' | 'deleted')}
	{@const list = matching(rows)}
	<div class="mt-5">
		<button
			type="button"
			role="checkbox"
			aria-checked={tickOf(rows) === 'all' ? 'true' : tickOf(rows) === 'some' ? 'mixed' : 'false'}
			onclick={() => toggleAll(rows)}
			class="w-full flex items-center gap-3 px-3 md:px-4 min-h-11 md:min-h-9 rounded-md text-left hover:bg-slate-50 dark:hover:bg-slate-800/60"
		>
			{@render tick(tickOf(rows))}
			<span class="flex-1 min-w-0 text-sm font-semibold text-slate-900 dark:text-slate-100">{title}</span>
			<span class="shrink-0 text-xs tabular-nums text-slate-500 dark:text-slate-400">{countOf(rows)} of {rows.length}</span>
		</button>
		<div class="mt-1 rounded-lg border border-slate-200 dark:border-slate-800 px-1 md:px-2">
			{#each list.slice(0, shown[key]) as row (row.path)}
				{@render fileRow(row)}
			{:else}
				<p class="py-4 text-center text-sm text-slate-500 dark:text-slate-400">No file matches “{query}”.</p>
			{/each}
			{#if list.length > shown[key]}
				<button
					type="button"
					onclick={() => (shown = { ...shown, [key]: shown[key] + PAGE })}
					class="w-full min-h-11 md:min-h-9 text-xs font-medium text-violet-600 dark:text-violet-400 hover:bg-violet-500/10 rounded-md"
				>
					Show {Math.min(PAGE, list.length - shown[key])} more of {list.length - shown[key]}
				</button>
			{/if}
		</div>
	</div>
{/snippet}

<Modal
	isOpen={!!request}
	title={words.title}
	size="md"
	mobileFullscreen={hasList}
	onClose={cancel}
>
	{#snippet children()}
		<p class="text-sm text-slate-600 dark:text-slate-400">{words.body}</p>
		{#if request?.quote}
			<p class="mt-3 px-3 py-2 rounded-lg bg-slate-50 dark:bg-slate-800/60 border-l-2 border-violet-400 text-sm text-slate-700 dark:text-slate-300 line-clamp-2 break-words">
				{request.quote}
			</p>
		{/if}

		{#if preview?.historyCleared}
			<p class="mt-4 text-sm text-amber-700 dark:text-amber-400">
				Storage cleanup removed the file history of these messages. Files they changed stay as they are now.
			</p>
		{/if}

		{#if aiRows.length + deletedRows.length > SEARCH_FROM}
			<div class="mt-5">
				<SearchField bind:value={query} placeholder="Search files…" />
			</div>
		{/if}

		{#if tooMany}
			<div class="mt-5 rounded-lg border border-slate-200 dark:border-slate-800 px-1 md:px-2">
				{#each groups as group (group)}
					{@const on = group !== 'unavailable' && groupOn(group)}
					<button
						type="button"
						role="checkbox"
						aria-checked={on}
						disabled={group === 'unavailable'}
						onclick={() => (groupAnswers = { ...groupAnswers, [group]: !groupOn(group) })}
						class="w-full flex items-center gap-3 px-2 min-h-12 md:min-h-10 text-left border-b last:border-b-0 border-slate-100 dark:border-slate-800"
					>
						{@render tick(on ? 'all' : 'none')}
						<span class="flex-1 min-w-0 truncate text-sm font-medium text-slate-800 dark:text-slate-200">{GROUP_LABEL[group]}</span>
						<span class="shrink-0 text-xs tabular-nums text-slate-500 dark:text-slate-400">{(preview?.counts[group] ?? 0).toLocaleString()} files</span>
					</button>
				{/each}
			</div>
			<p class="mt-2 text-xs text-slate-500 dark:text-slate-400">Too many files to list one by one. Each group goes back whole or not at all.</p>
		{:else if aiRows.length > 0}
			{@render fileList('Files that go back', aiRows, 'ai')}
		{:else if !preview?.historyCleared && uncovered.length === 0}
			<p class="mt-4 text-sm text-slate-500 dark:text-slate-400">No files change.</p>
		{/if}

		{#if uncovered.length > 0}
			<div class="mt-5">
				<h3 class="text-sm font-semibold text-slate-900 dark:text-slate-100">Can't be undone</h3>
				<p class="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
					Checkpoints don't keep very large files or ignored databases. These stay as they are now.
				</p>
				<div class="mt-2 rounded-lg border border-slate-200 dark:border-slate-800 px-3 md:px-4">
					{#each uncovered.slice(0, PAGE) as file (file.path)}
						<div class="flex items-center gap-3 min-h-11 md:min-h-9 border-b last:border-b-0 border-slate-100 dark:border-slate-800">
							<PathLabel path={file.path} nameClass="font-medium text-slate-500 dark:text-slate-400" />
							<span class="shrink-0 text-xs text-slate-500 dark:text-slate-400">{UNCOVERED_LABEL[file.change]}</span>
						</div>
					{/each}
					{#if uncovered.length > PAGE}
						<p class="py-2 text-xs text-slate-500 dark:text-slate-400">and {uncovered.length - PAGE} more</p>
					{/if}
				</div>
			</div>
		{/if}

		{#if deletedRows.length > 0}
			{@render fileList('Bring back deleted files', deletedRows, 'deleted')}
		{/if}
	{/snippet}

	{#snippet footer()}
		<button
			type="button"
			onclick={cancel}
			class="flex-1 md:flex-none px-5 min-h-11 md:min-h-10 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-sm font-semibold text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700"
		>
			Cancel
		</button>
		<button
			type="button"
			onclick={confirm}
			class="flex-1 md:flex-none px-5 min-h-11 md:min-h-10 rounded-lg bg-violet-600 hover:bg-violet-700 text-sm font-semibold text-white"
		>
			{words.confirm}
		</button>
	{/snippet}
</Modal>
