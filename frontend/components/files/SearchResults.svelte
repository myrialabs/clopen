<script lang="ts">
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import { getFileIcon } from '$frontend/utils/file-icon-mappings';
	import { getFolderIcon } from '$frontend/utils/folder-icon-mappings';
	import { normalizePath } from '$shared/utils/path';
	import { formatFileSize } from '$frontend/utils/format';
	import type { CodeSearchFile, NameSearchFile, SearchProgress } from '$frontend/services/files/search-stream';
	import type { SearchStatus } from './search-status';

	type CodeMatch = CodeSearchFile['matches'][number];

	interface Props {
		mode?: 'files' | 'code';
		query?: string;
		fileResults?: NameSearchFile[];
		codeResults?: CodeSearchFile[];
		status?: SearchStatus;
		progress?: SearchProgress | null;
		error?: string;
		/** Case / whole-word / regex / file filters are on — worth hinting at when nothing matched. */
		hasNarrowingOptions?: boolean;
		onStop?: () => void;
		onRetry?: () => void;
		onFileClick?: (file: NameSearchFile) => void;
		onCodeMatchClick?: (result: CodeSearchFile, match: CodeMatch) => void;
	}

	const {
		mode = 'files',
		query = '',
		fileResults = [],
		codeResults = [],
		status = 'idle',
		progress = null,
		error = '',
		hasNarrowingOptions = false,
		onStop,
		onRetry,
		onFileClick,
		onCodeMatchClick
	}: Props = $props();

	// ----------------------------------------------------------------------
	// Grouping: files git ignores are still searched, but listed apart so they
	// never bury the project's own files.
	// ----------------------------------------------------------------------

	const mainCode = $derived(codeResults.filter((r) => !r.ignored));
	const ignoredCode = $derived(codeResults.filter((r) => r.ignored));
	// File search lists names that match first, then entries only their path
	// matches (`app/views` finding `app/http/views.py`).
	const nameFiles = $derived(fileResults.filter((r) => !r.ignored && r.match === 'name'));
	const pathFiles = $derived(fileResults.filter((r) => !r.ignored && r.match === 'path'));
	const ignoredFiles = $derived(fileResults.filter((r) => r.ignored));

	const mainCount = $derived(mode === 'code' ? mainCode.length : nameFiles.length);
	const pathCount = $derived(mode === 'code' ? 0 : pathFiles.length);
	const ignoredCount = $derived(mode === 'code' ? ignoredCode.length : ignoredFiles.length);
	const resultCount = $derived(mode === 'code' ? codeResults.length : fileResults.length);

	let showIgnored = $state(false);

	// ----------------------------------------------------------------------
	// Progressive rendering: thousands of results stay smooth because cards are
	// only created as the list is scrolled toward them.
	// ----------------------------------------------------------------------

	const RENDER_STEP = 60;
	let renderLimit = $state(RENDER_STEP);
	let scrollEl = $state<HTMLDivElement>();
	let sentinelEl = $state<HTMLDivElement>();

	// One render budget runs down the sections in order: main, path, ignored.
	const visibleMainCount = $derived(Math.min(mainCount, renderLimit));
	const pathBudget = $derived(Math.max(0, renderLimit - mainCount));
	const visiblePathCount = $derived(Math.min(pathCount, pathBudget));
	const ignoredBudget = $derived(Math.max(0, renderLimit - mainCount - pathCount));
	const visibleIgnoredCount = $derived(showIgnored ? Math.min(ignoredCount, ignoredBudget) : 0);
	const hasMoreToRender = $derived(
		mainCount + pathCount > renderLimit || (showIgnored && ignoredCount > ignoredBudget)
	);

	$effect(() => {
		const el = sentinelEl;
		const root = scrollEl;
		if (!el || !root || !hasMoreToRender) return;
		const observer = new IntersectionObserver(
			(entries) => {
				if (entries[0]?.isIntersecting) renderLimit += RENDER_STEP;
			},
			{ root, rootMargin: '400px' }
		);
		observer.observe(el);
		return () => observer.disconnect();
	});

	// ----------------------------------------------------------------------
	// Per-file match lists start short; every match is already loaded.
	// ----------------------------------------------------------------------

	const INITIAL_SHOW = 10;
	const SHOW_MORE_STEP = 100;
	let showCountMap = $state(new Map<string, number>());

	// A new search starts from an empty list: reset what the old one expanded.
	// Only then — resetting on every streamed batch would collapse what the
	// user just opened.
	$effect(() => {
		if (resultCount === 0) {
			showCountMap = new Map();
			renderLimit = RENDER_STEP;
			showIgnored = false;
		}
	});

	function getShowCount(key: string): number {
		return showCountMap.get(key) || INITIAL_SHOW;
	}

	function handleShowMore(key: string, loaded: number) {
		const next = Math.min(getShowCount(key) + SHOW_MORE_STEP, loaded);
		showCountMap.set(key, next);
		showCountMap = new Map(showCountMap);
	}

	// ----------------------------------------------------------------------
	// Status line
	// ----------------------------------------------------------------------

	function n(value: number): string {
		return value.toLocaleString('en-US');
	}

	function plural(count: number, one: string, many: string): string {
		return `${n(count)} ${count === 1 ? one : many}`;
	}

	const matchCount = $derived(
		progress?.totalMatches ?? codeResults.reduce((sum, r) => sum + r.matches.length, 0)
	);

	const foundSummary = $derived(
		mode === 'code'
			? `${plural(matchCount, 'match', 'matches')} in ${plural(codeResults.length, 'file', 'files')}`
			: plural(fileResults.length, 'result', 'results')
	);

	const statusText = $derived.by(() => {
		switch (status) {
			case 'searching': {
				const scanned = progress?.scannedFiles ?? 0;
				const found = mode === 'code'
					? plural(matchCount, 'match', 'matches')
					: plural(fileResults.length, 'result', 'results');
				return `Searching… ${plural(scanned, 'file', 'files')} checked · ${found}`;
			}
			case 'stopped':
				return `${error || 'Stopped'} · ${foundSummary}`;
			case 'error':
				return 'Search could not run';
			default:
				return foundSummary;
		}
	});

	// ----------------------------------------------------------------------
	// Rendering helpers
	// ----------------------------------------------------------------------

	function escapeHtml(str: string): string {
		return str
			.replace(/&/g, '&amp;')
			.replace(/</g, '&lt;')
			.replace(/>/g, '&gt;')
			.replace(/"/g, '&quot;')
			.replace(/'/g, '&#39;');
	}

	function escapeRegex(str: string): string {
		return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	}

	const MARK_CLASS = 'bg-yellow-200 dark:bg-yellow-600/50 text-slate-900 dark:text-slate-100 rounded-sm px-0.5';

	// The words of a file-search query — the server matches each on its own.
	const queryWords = $derived(query.trim().split(/[\s/\\]+/).filter(Boolean));

	/** Highlight every occurrence of every query word in `text`. */
	function highlightWords(text: string, words: string[]): string {
		if (words.length === 0) return escapeHtml(text);
		const regex = new RegExp(words.map(escapeRegex).sort((a, b) => b.length - a.length).join('|'), 'gi');
		let html = '';
		let last = 0;
		for (const match of text.matchAll(regex)) {
			if (match[0].length === 0) continue;
			html += escapeHtml(text.slice(last, match.index)) + `<mark class="${MARK_CLASS}">${escapeHtml(match[0])}</mark>`;
			last = match.index + match[0].length;
		}
		return html + escapeHtml(text.slice(last));
	}

	/**
	 * A short window of the line around the match, the match highlighted. The
	 * server already sends the match's exact position and length within `text`.
	 */
	function renderMatchSnippet(match: CodeMatch): string {
		const text = match.text;
		const maxLength = 35;
		const matchStart = Math.max(0, match.previewColumn - 1);
		const matchLength = Math.max(0, match.length);

		if (matchStart >= text.length) {
			const truncated = text.trim().substring(0, maxLength);
			return escapeHtml(truncated) + (text.trim().length > maxLength ? '…' : '');
		}

		const contextSize = Math.max(0, Math.floor((maxLength - matchLength) / 2));
		let start = Math.max(0, matchStart - contextSize);
		let end = Math.min(text.length, matchStart + matchLength + contextSize);
		if (start === 0) {
			end = Math.min(text.length, Math.max(end, maxLength));
		} else if (end === text.length) {
			start = Math.max(0, Math.min(start, text.length - maxLength));
		}

		const prefix = start > 0 ? '…' : '';
		const suffix = end < text.length ? '…' : '';
		const before = escapeHtml(text.substring(start, matchStart)).trimStart();
		const matched = escapeHtml(text.substring(matchStart, matchStart + matchLength));
		const after = escapeHtml(text.substring(matchStart + matchLength, end)).trimEnd();

		return `${prefix}${before}<mark class="${MARK_CLASS}">${matched}</mark>${after}${suffix}`;
	}
</script>

{#snippet codeCard(result: CodeSearchFile)}
	{@const resultKey = normalizePath(result.relativePath)}
	{@const visibleCount = getShowCount(resultKey)}
	{@const loaded = result.matches.length}
	{@const hiddenLoaded = Math.max(0, loaded - visibleCount)}
	{@const notLoaded = Math.max(0, result.totalMatches - loaded)}
	<div class="border border-slate-200 dark:border-slate-700 rounded-lg overflow-hidden bg-white dark:bg-slate-800/50">
		<div class="px-3 py-1.5 bg-slate-50 dark:bg-slate-800 border-b border-slate-200 dark:border-slate-700">
			<div class="flex items-center gap-2" title={resultKey}>
				<Icon name={getFileIcon(result.file)} class="flex-shrink-0 w-4 h-4" />
				<p class="text-xs font-semibold text-slate-700 dark:text-slate-300 truncate">
					{result.file}
				</p>
				<p class="text-xs text-slate-400 dark:text-slate-500 truncate font-mono flex-1 min-w-0">
					{resultKey}
				</p>
				<span class="flex-shrink-0 text-xs text-violet-600 dark:text-violet-400 font-bold tabular-nums">
					{n(result.totalMatches)}
				</span>
			</div>
		</div>

		<div class="divide-y divide-slate-100 dark:divide-slate-700/50">
			{#each result.matches.slice(0, visibleCount) as match (match.line + ':' + match.column)}
				<button
					class="w-full px-3 py-1.5 hover:bg-slate-50 dark:hover:bg-slate-700/30 transition-colors text-left"
					onclick={() => onCodeMatchClick?.(result, match)}
				>
					<div class="flex items-center gap-2">
						<span class="flex-shrink-0 text-xs text-slate-400 dark:text-slate-500 font-mono min-w-8 text-right tabular-nums">
							{match.line}
						</span>
						<span class="flex-1 min-w-0 text-xs text-slate-600 dark:text-slate-400 font-mono truncate">{@html renderMatchSnippet(match)}</span>
					</div>
				</button>
			{/each}

			{#if hiddenLoaded > 0}
				<button
					class="w-full px-3 py-2 text-center hover:bg-slate-50 dark:hover:bg-slate-700/30 transition-colors cursor-pointer"
					onclick={() => handleShowMore(resultKey, loaded)}
				>
					<p class="text-xs text-violet-600 dark:text-violet-400 font-medium">
						{#if hiddenLoaded > SHOW_MORE_STEP}
							Show {n(SHOW_MORE_STEP)} more ({n(hiddenLoaded)} remaining)
						{:else}
							Show {n(hiddenLoaded)} more
						{/if}
					</p>
				</button>
			{:else if notLoaded > 0}
				<p class="px-3 py-1.5 text-center text-xs text-slate-400 dark:text-slate-500">
					+{n(notLoaded)} more past the result limit
				</p>
			{/if}
		</div>
	</div>
{/snippet}

{#snippet fileRow(result: NameSearchFile)}
	{@const isFolder = result.type === 'directory'}
	{@const relPath = normalizePath(result.relativePath)}
	<button
		class="w-full flex items-center gap-2 px-2 py-1.5 rounded-md hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors text-left group"
		title={isFolder ? `${relPath} — show in Explorer` : relPath}
		onclick={() => onFileClick?.(result)}
	>
		<span class="flex-shrink-0">
			<Icon name={isFolder ? getFolderIcon(result.name, false) : getFileIcon(result.name)} />
		</span>
		<div class="flex-1 min-w-0">
			<p class="text-sm font-medium text-slate-700 dark:text-slate-300 truncate">
				{#if result.match === 'name'}
					{@html highlightWords(result.name, queryWords)}
				{:else}
					{result.name}
				{/if}{#if isFolder}<span class="text-slate-400 dark:text-slate-500">/</span>{/if}
			</p>
			<p class="text-xs text-slate-500 dark:text-slate-400 truncate font-mono">
				{#if result.match === 'path'}
					{@html highlightWords(relPath, queryWords)}
				{:else}
					{relPath}
				{/if}
			</p>
		</div>
		{#if isFolder}
			<span class="flex-shrink-0 text-xs text-slate-400 dark:text-slate-500">Folder</span>
		{:else if result.size}
			<span class="flex-shrink-0 text-xs text-slate-400 dark:text-slate-500">
				{formatFileSize(result.size)}
			</span>
		{/if}
	</button>
{/snippet}

<div class="relative flex flex-col h-full overflow-hidden">
	<!-- Activity bar: moves for as long as results may still arrive -->
	<div class="h-0.5 shrink-0 overflow-hidden {status === 'searching' ? 'bg-violet-100 dark:bg-violet-900/40' : ''}" aria-hidden="true">
		{#if status === 'searching'}
			<div class="search-activity h-full w-1/3 bg-violet-500 dark:bg-violet-400 rounded-full"></div>
		{/if}
	</div>

	<!-- Status line -->
	{#if status !== 'idle'}
		<div
			class="flex flex-wrap items-center gap-x-2 gap-y-1 px-3 py-1.5 border-b border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/50"
			role="status"
			aria-live="polite"
		>
			<div class="flex items-center gap-1.5 min-w-0 flex-1">
				{#if status === 'searching'}
					<span class="w-3 h-3 shrink-0 border-2 border-violet-600 dark:border-violet-400 border-t-transparent dark:border-t-transparent rounded-full animate-spin"></span>
				{:else if status === 'stopped'}
					<Icon name="lucide:circle-pause" class="w-3.5 h-3.5 shrink-0 text-slate-400" />
				{:else if status === 'error'}
					<Icon name="lucide:circle-alert" class="w-3.5 h-3.5 shrink-0 text-red-500" />
				{/if}
				<p class="text-xs text-slate-600 dark:text-slate-400 font-medium tabular-nums truncate" title={statusText}>
					{statusText}
				</p>
			</div>
			{#if status === 'searching' && onStop}
				<button
					class="shrink-0 inline-flex items-center gap-1 min-h-7 px-2.5 text-xs font-medium rounded-md border border-slate-300 dark:border-slate-600 text-slate-700 dark:text-slate-300 hover:bg-white dark:hover:bg-slate-700 transition-colors"
					onclick={onStop}
					title="Stop searching"
				>
					<Icon name="lucide:square" class="w-3 h-3" />
					Stop
				</button>
			{:else if (status === 'stopped' || status === 'error') && onRetry}
				<button
					class="shrink-0 inline-flex items-center gap-1 min-h-7 px-2.5 text-xs font-medium rounded-md text-violet-700 dark:text-violet-300 hover:bg-violet-50 dark:hover:bg-violet-900/30 transition-colors"
					onclick={onRetry}
				>
					<Icon name="lucide:rotate-cw" class="w-3 h-3" />
					Search again
				</button>
			{/if}
		</div>
	{/if}

	{#if status === 'limit'}
		<div class="mx-2 mt-2 flex items-start gap-2 px-3 py-2 rounded-md border border-amber-300 dark:border-amber-700/60 bg-amber-50 dark:bg-amber-900/20 text-xs text-amber-800 dark:text-amber-300">
			<Icon name="lucide:triangle-alert" class="w-3.5 h-3.5 mt-px shrink-0" />
			<p class="min-w-0">Showing the first {n(mode === 'code' ? matchCount : fileResults.length)} {mode === 'code' ? 'matches' : 'results'} — refine your search to see the rest.</p>
		</div>
	{:else if status === 'error'}
		<div class="mx-2 mt-2 flex items-start gap-2 px-3 py-2 rounded-md border border-red-300 dark:border-red-800/60 bg-red-50 dark:bg-red-900/20 text-xs text-red-700 dark:text-red-300">
			<Icon name="lucide:circle-alert" class="w-3.5 h-3.5 mt-px shrink-0" />
			<p class="min-w-0 break-words">{error || 'Search failed'}</p>
		</div>
	{/if}

	<div bind:this={scrollEl} class="flex-1 overflow-auto p-2">
		{#if resultCount === 0}
			{#if status === 'searching'}
				<div class="flex flex-col items-center justify-center gap-2 py-12 px-3 text-center">
					<p class="text-sm text-slate-500 dark:text-slate-400">Looking through the project…</p>
					<p class="text-xs text-slate-400 dark:text-slate-500">Results appear here as soon as they are found.</p>
				</div>
			{:else if status !== 'error'}
				<div class="flex flex-col items-center justify-center gap-3 py-12 px-3 text-center">
					<div class="w-12 h-12 bg-slate-100 dark:bg-slate-800 rounded-full flex items-center justify-center">
						<Icon name="lucide:search-x" class="w-6 h-6 text-slate-500" />
					</div>
					<p class="text-sm text-slate-600 dark:text-slate-400 break-words max-w-full">
						{#if status === 'stopped'}
							Stopped before anything matched
						{:else}
							No {mode === 'code' ? 'matches' : 'files or folders'} found for "{query}"
						{/if}
					</p>
					{#if hasNarrowingOptions && status !== 'stopped'}
						<p class="text-xs text-slate-400 dark:text-slate-500">
							Match case, whole word, regex or file filters are on — try turning them off.
						</p>
					{/if}
				</div>
			{/if}
		{:else}
			<div class={mode === 'code' ? 'space-y-2' : 'space-y-0.5'}>
				{#if mode === 'code'}
					{#each mainCode.slice(0, visibleMainCount) as result (result.relativePath)}
						{@render codeCard(result)}
					{/each}
				{:else}
					{#each nameFiles.slice(0, visibleMainCount) as result (result.relativePath)}
						{@render fileRow(result)}
					{/each}
				{/if}
			</div>

			{#if visiblePathCount > 0}
				<div class={mainCount > 0 ? 'mt-3' : ''}>
					<p class="flex items-center gap-1.5 min-h-7 px-2 text-xs font-medium text-slate-500 dark:text-slate-400">
						<Icon name="lucide:folder-tree" class="w-3.5 h-3.5 shrink-0" />
						<span class="truncate">Matching path</span>
						<span class="ml-auto tabular-nums">{n(pathCount)}</span>
					</p>
					<div class="space-y-0.5">
						{#each pathFiles.slice(0, visiblePathCount) as result (result.relativePath)}
							{@render fileRow(result)}
						{/each}
					</div>
				</div>
			{/if}

			{#if ignoredCount > 0 && visibleMainCount + visiblePathCount >= mainCount + pathCount}
				<div class={mainCount + pathCount > 0 ? 'mt-3' : ''}>
					<button
						class="w-full flex items-center gap-1.5 min-h-8 px-2 rounded-md text-xs font-medium text-slate-500 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
						onclick={() => { showIgnored = !showIgnored; }}
						aria-expanded={showIgnored}
						title="Files your .gitignore excludes — still searched, listed separately"
					>
						<Icon name={showIgnored ? 'lucide:chevron-down' : 'lucide:chevron-right'} class="w-3.5 h-3.5 shrink-0" />
						<Icon name="lucide:eye-off" class="w-3.5 h-3.5 shrink-0" />
						<span class="truncate">In ignored files</span>
						<span class="ml-auto tabular-nums">{n(ignoredCount)}</span>
					</button>
					{#if showIgnored}
						<div class="mt-1 opacity-80 {mode === 'code' ? 'space-y-2' : 'space-y-0.5'}">
							{#if mode === 'code'}
								{#each ignoredCode.slice(0, visibleIgnoredCount) as result (result.relativePath)}
									{@render codeCard(result)}
								{/each}
							{:else}
								{#each ignoredFiles.slice(0, visibleIgnoredCount) as result (result.relativePath)}
									{@render fileRow(result)}
								{/each}
							{/if}
						</div>
					{/if}
				</div>
			{/if}

			{#if hasMoreToRender}
				<div bind:this={sentinelEl} class="h-8" aria-hidden="true"></div>
			{/if}
		{/if}
	</div>
</div>

<style>
	.search-activity {
		animation: search-activity 1.1s ease-in-out infinite;
	}

	@keyframes search-activity {
		0% {
			transform: translateX(-100%);
		}
		100% {
			transform: translateX(300%);
		}
	}

	@media (prefers-reduced-motion: reduce) {
		.search-activity {
			animation-duration: 3s;
		}
	}
</style>
