<!--
  The restore dialog — one for every way into a restore (see restore-flow.ts).

  With nothing changed outside the chat it is a plain confirmation. Otherwise
  it lists what changed since the restore point without this chat's AI doing
  it, as at most four rows, one per kind of change, each a single checkbox:
  however many files a script touched, the first screen stays four lines.
  "Review" opens a group's files, folder by folder, loaded a page at a time,
  with a search once the list is long. A row opens its comparison on demand,
  so the dialog never reads hundreds of files to open.

  Each file row spells out what the restore will do to it, and the words
  follow the checkbox ("Bring back" / "Keep deleted"), so a tick never needs
  guessing. The only default tick is a deleted file git cannot bring back —
  and the Undo after the restore makes every choice here safe to try.
-->
<script lang="ts">
	import Modal from '$frontend/components/common/overlay/Modal.svelte';
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import PathLabel from '$frontend/components/git/PathLabel.svelte';
	import DiffBlock from '$frontend/components/chat/tools/variants/classic/components/DiffBlock.svelte';
	import { restoreDialog, answerRestore } from '$frontend/stores/ui/restore-dialog.svelte';
	import { snapshotService, type RestoreFileCompare } from '$frontend/services/snapshot/snapshot.service';
	import { hasPrivateKey, hasSecrets, maskSecretText } from '$frontend/components/files/secret-mask';
	import { RESTORE_GROUPS, type RestoreGroup, type RestoreItem } from '$shared/types/restore';

	/** At or below this many files, they are listed directly — no groups to open. */
	const FLAT_LIMIT = 5;
	/** Files shown per folder (or search) before "Show more". */
	const PAGE = 100;
	/** A group this long gets a search box. */
	const SEARCH_FROM = 30;

	const GROUP_LABEL: Record<RestoreGroup, string> = {
		deleted: 'Bring back deleted files',
		edited: 'Undo your edits',
		added: 'Remove files you added',
		'other-chat': "Undo another chat's changes"
	};

	const request = $derived(restoreDialog.request);
	const preview = $derived(request?.preview ?? null);
	const items = $derived(preview?.items ?? []);
	const tooMany = $derived(preview?.tooMany ?? false);
	const groups = $derived(RESTORE_GROUPS.filter((group) => (preview?.counts[group].total ?? 0) > 0));
	const hasList = $derived(groups.length > 0);
	const flat = $derived(!tooMany && items.length <= FLAT_LIMIT);

	let selected = $state<Set<string>>(new Set());
	/** Whole-group answers, for a list too long to send. */
	let groupAnswers = $state<Partial<Record<RestoreGroup, boolean>>>({});
	let reviewing = $state<RestoreGroup | null>(null);
	let query = $state('');
	let openFolders = $state<Set<string>>(new Set());
	let pageLimits = $state<Record<string, number>>({});
	let comparing = $state<string | null>(null);
	let compares = $state<Record<string, { loading: boolean; data?: RestoreFileCompare; error?: string }>>({});

	// A new question starts from its own defaults.
	let shownPreview: typeof preview = null;
	$effect(() => {
		if (preview === shownPreview) return;
		shownPreview = preview;
		selected = new Set(items.filter((item) => item.checked).map((item) => item.path));
		groupAnswers = {};
		reviewing = null;
		query = '';
		openFolders = new Set();
		pageLimits = {};
		comparing = null;
		compares = {};
	});

	const byGroup = $derived.by(() => {
		const map = new Map<RestoreGroup, RestoreItem[]>();
		for (const item of items) {
			const list = map.get(item.group) ?? [];
			list.push(item);
			map.set(item.group, list);
		}
		return map;
	});

	type Tick = 'all' | 'some' | 'none';

	function tickOf(list: RestoreItem[]): Tick {
		const count = list.filter((item) => selected.has(item.path)).length;
		return count === 0 ? 'none' : count === list.length ? 'all' : 'some';
	}

	function groupChecked(group: RestoreGroup): number {
		if (!tooMany) return (byGroup.get(group) ?? []).filter((item) => selected.has(item.path)).length;
		const count = preview!.counts[group];
		const answer = groupAnswers[group];
		return answer === undefined ? count.checked : answer ? count.total : 0;
	}

	function groupTick(group: RestoreGroup): Tick {
		const checked = groupChecked(group);
		const total = preview?.counts[group].total ?? 0;
		return checked === 0 ? 'none' : checked === total ? 'all' : 'some';
	}

	/** Some or none ticks all; all ticks none — the way a file manager's header box works. */
	function toggleList(list: RestoreItem[]) {
		const next = new Set(selected);
		const on = tickOf(list) !== 'all';
		for (const item of list) {
			if (on) next.add(item.path);
			else next.delete(item.path);
		}
		selected = next;
	}

	function toggleGroup(group: RestoreGroup) {
		if (tooMany) {
			groupAnswers = { ...groupAnswers, [group]: groupTick(group) !== 'all' };
			return;
		}
		toggleList(byGroup.get(group) ?? []);
	}

	function toggleItem(path: string) {
		const next = new Set(selected);
		if (next.has(path)) next.delete(path);
		else next.add(path);
		selected = next;
	}

	/** What happened to the file. */
	function statusOf(item: RestoreItem): string {
		const verb = item.change === 'deleted' ? 'Deleted' : item.change === 'added' ? 'Added' : 'Edited';
		const who = item.group === 'other-chat' ? ' by another chat' : '';
		const git = item.change === 'deleted' && item.inGit ? ' (in git)' : '';
		return `${verb}${who}${git}`;
	}

	/** What the restore does to the file — it follows the checkbox, so a tick never needs guessing. */
	function outcomeOf(item: RestoreItem, on: boolean): string {
		if (item.change === 'deleted') return on ? 'Bring back' : 'Keep deleted';
		if (item.change === 'added') return on ? 'Remove' : 'Keep';
		if (item.group === 'other-chat') return on ? 'Undo' : 'Keep';
		return on ? 'Undo edit' : 'Keep my edit';
	}

	// ---- Review screen ----

	const reviewItems = $derived(reviewing ? (byGroup.get(reviewing) ?? []) : []);
	const searchResults = $derived.by(() => {
		const needle = query.trim().toLowerCase();
		return needle ? reviewItems.filter((item) => item.path.toLowerCase().includes(needle)) : null;
	});

	interface Folder {
		dir: string;
		items: RestoreItem[];
	}

	const folders = $derived.by<Folder[]>(() => {
		const map = new Map<string, RestoreItem[]>();
		for (const item of reviewItems) {
			const slash = item.path.lastIndexOf('/');
			const dir = slash === -1 ? '' : item.path.slice(0, slash);
			const list = map.get(dir) ?? [];
			list.push(item);
			map.set(dir, list);
		}
		return [...map.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([dir, list]) => ({ dir, items: list }));
	});

	function openReview(group: RestoreGroup) {
		reviewing = group;
		query = '';
		comparing = null;
		openFolders = new Set();
	}

	function toggleFolder(dir: string) {
		const next = new Set(openFolders);
		if (next.has(dir)) next.delete(dir);
		else next.add(dir);
		openFolders = next;
	}

	function limitOf(key: string): number {
		return pageLimits[key] ?? PAGE;
	}

	function showMore(key: string) {
		pageLimits = { ...pageLimits, [key]: limitOf(key) + PAGE };
	}

	// ---- Comparison ----

	async function toggleCompare(item: RestoreItem) {
		if (comparing === item.path) {
			comparing = null;
			return;
		}
		comparing = item.path;
		if (compares[item.path]?.data || compares[item.path]?.loading || !request) return;
		compares = { ...compares, [item.path]: { loading: true } };
		try {
			const data = await snapshotService.readRestoreFile(request.sessionId, item.path, item.targetHash);
			compares = { ...compares, [item.path]: { loading: false, data } };
		} catch (error) {
			compares = { ...compares, [item.path]: { loading: false, error: error instanceof Error ? error.message : 'Could not read the file' } };
		}
	}

	/** Dotenv values and key bodies stay covered here too. */
	function covered(path: string, text: string | null): string {
		if (!text) return '';
		return hasSecrets(path, text) ? maskSecretText(path, text, hasPrivateKey(text)) : text;
	}

	// ---- Answer ----

	function cancel() {
		answerRestore(null);
	}

	function confirm() {
		answerRestore(tooMany ? { groups: { ...groupAnswers } } : { paths: [...selected] });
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

{#snippet fileRow(item: RestoreItem)}
	{@const compare = compares[item.path]}
	{@const on = selected.has(item.path)}
	<div class="border-b last:border-b-0 border-slate-100 dark:border-slate-800">
		<div class="flex items-center gap-1">
			<button
				type="button"
				role="checkbox"
				aria-checked={on}
				onclick={() => toggleItem(item.path)}
				class="flex-1 min-w-0 flex items-center gap-3 px-2 min-h-11 md:min-h-9 rounded-md text-left hover:bg-slate-50 dark:hover:bg-slate-800/60"
			>
				{@render tick(on ? 'all' : 'none')}
				<span class="min-w-0 flex-1 flex flex-col gap-0.5 py-1.5 md:flex-row md:items-center md:gap-3 md:py-0">
					<PathLabel path={item.path} nameClass="font-medium text-slate-800 dark:text-slate-200" />
					<span class="shrink-0 flex items-center gap-1.5 text-xs">
						<span class="text-slate-500 dark:text-slate-400">{statusOf(item)}</span>
						<Icon name="lucide:arrow-right" class="w-3 h-3 text-slate-400" />
						<span class={on ? 'font-semibold text-violet-600 dark:text-violet-400' : 'text-slate-500 dark:text-slate-400'}>{outcomeOf(item, on)}</span>
					</span>
				</span>
			</button>
			<button
				type="button"
				onclick={() => toggleCompare(item)}
				aria-expanded={comparing === item.path}
				aria-label={comparing === item.path ? 'Hide the comparison' : 'Compare with this point'}
				title={comparing === item.path ? 'Hide the comparison' : 'Compare with this point'}
				class="shrink-0 w-11 h-11 md:w-8 md:h-8 flex items-center justify-center rounded-md text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800"
			>
				<Icon name={comparing === item.path ? 'lucide:chevron-up' : 'lucide:chevron-down'} class="w-4 h-4" />
			</button>
		</div>
		{#if comparing === item.path}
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
					<DiffBlock oldString={covered(item.path, compare.data.before)} newString={covered(item.path, compare.data.after)} />
				{/if}
			</div>
		{/if}
	</div>
{/snippet}

{#snippet pagedFiles(list: RestoreItem[], key: string)}
	{#each list.slice(0, limitOf(key)) as item (item.path)}
		{@render fileRow(item)}
	{/each}
	{#if list.length > limitOf(key)}
		<button
			type="button"
			onclick={() => showMore(key)}
			class="w-full min-h-11 md:min-h-9 text-xs font-medium text-violet-600 dark:text-violet-400 hover:bg-violet-500/10 rounded-md"
		>
			Show {Math.min(PAGE, list.length - limitOf(key))} more of {list.length - limitOf(key)}
		</button>
	{/if}
{/snippet}

<Modal
	isOpen={!!request}
	title="Restore to this point?"
	size="md"
	mobileFullscreen={hasList}
	onClose={cancel}
>
	{#snippet children()}
		{#if reviewing}
			{@const group = reviewing}
			<!-- Review: one group's files, folder by folder. -->
			<div class="space-y-3">
				<div class="flex items-center gap-2">
					<button
						type="button"
						onclick={() => (reviewing = null)}
						title="Back"
						aria-label="Back"
						class="shrink-0 w-11 h-11 md:w-8 md:h-8 -ml-2 flex items-center justify-center rounded-md text-slate-500 hover:text-slate-900 dark:hover:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800"
					>
						<Icon name="lucide:chevron-left" class="w-5 h-5" />
					</button>
					<button
						type="button"
						role="checkbox"
						aria-checked={groupTick(group) === 'all' ? 'true' : groupTick(group) === 'some' ? 'mixed' : 'false'}
						onclick={() => toggleGroup(group)}
						class="flex-1 min-w-0 flex items-center gap-3 min-h-11 md:min-h-9 px-2 rounded-md text-left hover:bg-slate-50 dark:hover:bg-slate-800/60"
					>
						{@render tick(groupTick(group))}
						<span class="flex-1 min-w-0 truncate text-sm font-semibold text-slate-900 dark:text-slate-100">{GROUP_LABEL[group]}</span>
						<span class="shrink-0 text-xs text-slate-500 dark:text-slate-400">{groupChecked(group)} of {reviewItems.length}</span>
					</button>
				</div>

				{#if reviewItems.length > SEARCH_FROM}
					<label class="flex items-center gap-2 px-3 h-10 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 focus-within:border-violet-500">
						<Icon name="lucide:search" class="w-4 h-4 text-slate-400 shrink-0" />
						<input
							type="search"
							bind:value={query}
							placeholder="Search files…"
							class="flex-1 min-w-0 bg-transparent text-sm outline-none text-slate-800 dark:text-slate-200 placeholder:text-slate-400"
						/>
					</label>
				{/if}

				<div>
					{#if searchResults}
						{#if searchResults.length === 0}
							<p class="py-6 text-center text-sm text-slate-500 dark:text-slate-400">No file matches “{query}”.</p>
						{:else}
							{@render pagedFiles(searchResults, `search:${query}`)}
						{/if}
					{:else if folders.length === 1}
						{@render pagedFiles(folders[0].items, `folder:${folders[0].dir}`)}
					{:else}
						{#each folders as folder (folder.dir)}
							{@const open = openFolders.has(folder.dir)}
							<div class="border-b last:border-b-0 border-slate-100 dark:border-slate-800">
								<div class="flex items-center gap-1">
									<button
										type="button"
										role="checkbox"
										aria-checked={tickOf(folder.items) === 'all' ? 'true' : tickOf(folder.items) === 'some' ? 'mixed' : 'false'}
										onclick={() => toggleList(folder.items)}
										class="flex-1 min-w-0 flex items-center gap-3 px-2 min-h-11 md:min-h-9 rounded-md text-left hover:bg-slate-50 dark:hover:bg-slate-800/60"
									>
										{@render tick(tickOf(folder.items))}
										<Icon name="lucide:folder" class="w-4 h-4 shrink-0 text-slate-400" />
										<span class="min-w-0 flex-1 truncate text-sm text-slate-800 dark:text-slate-200" dir="rtl" title={folder.dir || 'Project folder'}>
											<bdi dir="ltr">{folder.dir ? `${folder.dir}/` : 'Project folder'}</bdi>
										</span>
										<span class="shrink-0 text-xs text-slate-500 dark:text-slate-400">{folder.items.length} {folder.items.length === 1 ? 'file' : 'files'}</span>
									</button>
									<button
										type="button"
										onclick={() => toggleFolder(folder.dir)}
										aria-expanded={open}
										title={open ? 'Hide files' : 'Show files'}
										aria-label={open ? 'Hide files' : 'Show files'}
										class="shrink-0 w-11 h-11 md:w-8 md:h-8 flex items-center justify-center rounded-md text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800"
									>
										<Icon name={open ? 'lucide:chevron-up' : 'lucide:chevron-down'} class="w-4 h-4" />
									</button>
								</div>
								{#if open}
									<div class="pl-6 pb-1">
										{@render pagedFiles(folder.items, `folder:${folder.dir}`)}
									</div>
								{/if}
							</div>
						{/each}
					{/if}
				</div>
			</div>
		{:else}
			<p class="text-sm text-slate-600 dark:text-slate-400">
				The chat and the AI's file changes go back to this message.
			</p>
			{#if request?.quote}
				<p class="mt-3 px-3 py-2 rounded-lg bg-slate-50 dark:bg-slate-800/60 border-l-2 border-violet-400 text-sm text-slate-700 dark:text-slate-300 line-clamp-2 break-words">
					{request.quote}
				</p>
			{/if}

			{#if hasList}
				<div class="mt-5">
					<h3 class="text-sm font-semibold text-slate-900 dark:text-slate-100">Changed outside the chat</h3>

					<div class="mt-2 rounded-lg border border-slate-200 dark:border-slate-800 px-1 md:px-2">
						{#if flat}
							{#each items as item (item.path)}
								{@render fileRow(item)}
							{/each}
						{:else}
							{#each groups as group (group)}
								{@const total = preview?.counts[group].total ?? 0}
								<div class="flex items-center gap-1 border-b last:border-b-0 border-slate-100 dark:border-slate-800">
									<button
										type="button"
										role="checkbox"
										aria-checked={groupTick(group) === 'all' ? 'true' : groupTick(group) === 'some' ? 'mixed' : 'false'}
										onclick={() => toggleGroup(group)}
										class="flex-1 min-w-0 flex items-center gap-3 px-2 min-h-12 md:min-h-10 rounded-md text-left hover:bg-slate-50 dark:hover:bg-slate-800/60"
									>
										{@render tick(groupTick(group))}
										<span class="flex-1 min-w-0 truncate text-sm font-medium text-slate-800 dark:text-slate-200">{GROUP_LABEL[group]}</span>
										<span class="shrink-0 text-xs tabular-nums text-slate-500 dark:text-slate-400">{groupChecked(group).toLocaleString()} of {total.toLocaleString()}</span>
									</button>
									{#if !tooMany}
										<button
											type="button"
											onclick={() => openReview(group)}
											class="shrink-0 flex items-center gap-0.5 px-2 min-h-11 md:min-h-8 rounded-md text-xs font-medium text-violet-600 dark:text-violet-400 hover:bg-violet-500/10"
										>
											Review
											<Icon name="lucide:chevron-right" class="w-3.5 h-3.5" />
										</button>
									{/if}
								</div>
							{/each}
						{/if}
					</div>

					{#if tooMany}
						<p class="mt-2 text-xs text-slate-500 dark:text-slate-400">
							Too many files to list one by one — each group goes back whole or not at all.
						</p>
					{/if}
				</div>
			{/if}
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
			Restore
		</button>
	{/snippet}
</Modal>
