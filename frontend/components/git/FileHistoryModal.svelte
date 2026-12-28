<script lang="ts">
	/**
	 * The commits that changed one file or folder, newest first, with each
	 * commit's change to it beside the list.
	 *
	 * A file is followed across renames, so the diff for an older commit is
	 * narrowed to the name the file had then. "Whole commit" widens it to
	 * everything that commit changed. When the path has uncommitted changes they
	 * sit above the newest commit.
	 */
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import Modal from '$frontend/components/common/overlay/Modal.svelte';
	import DiffViewer from '$frontend/components/git/DiffViewer.svelte';
	import { fileHistoryState, closeFileHistory } from '$frontend/stores/ui/file-history.svelte';
	import { projectState } from '$frontend/stores/core/projects.svelte';
	import { gitStatusState } from '$frontend/stores/features/git-status.svelte';
	import { showError, showInfo } from '$frontend/stores/ui/notification.svelte';
	import { copyText } from '$frontend/utils/clipboard';
	import { relativeTime } from '$frontend/utils/relative-time';
	import type { GitFileDiff, GitPathCommit } from '$shared/types/git';
	import ws from '$frontend/utils/ws';
	import { debug } from '$shared/utils/logger';

	const PAGE = 50;
	const WORKING = 'working';

	const projectId = $derived(projectState.currentProject?.id || '');
	const projectPath = $derived(projectState.currentProject?.path || '');
	const path = $derived(fileHistoryState.path);
	const name = $derived(path?.split('/').pop() ?? '');

	let commits = $state<GitPathCommit[]>([]);
	let repoPath = $state<string | undefined>(undefined);
	let hasMore = $state(false);
	let isLoadingList = $state(false);
	let selected = $state<string | null>(null);
	let wholeCommit = $state(false);
	let diffs = $state<GitFileDiff[]>([]);
	let diffIndex = $state(0);
	let isLoadingDiff = $state(false);
	let commitBody = $state('');
	/** On a phone the list and the diff take turns on screen. */
	let showDiffOnPhone = $state(false);

	/** Uncommitted changes under the path — tracked ones; an untracked file has no history to sit above. */
	const hasWorkingChanges = $derived.by(() => {
		if (!path || !projectPath) return false;
		const sep = projectPath.includes('\\') ? '\\' : '/';
		const absolute = `${projectPath}${sep}${sep === '\\' ? path.replace(/\//g, '\\') : path}`;
		const code = gitStatusState.map.get(absolute) ?? gitStatusState.folderMap.get(absolute);
		return !!code && code !== '?';
	});

	const selectedCommit = $derived(commits.find((commit) => commit.hash === selected) ?? null);

	let listToken = 0;
	$effect(() => {
		const target = path;
		void fileHistoryState.token;
		if (!target || !projectId) return;
		const token = ++listToken;
		commits = [];
		repoPath = undefined;
		hasMore = false;
		diffs = [];
		selected = null;
		wholeCommit = false;
		showDiffOnPhone = !!fileHistoryState.commitHash;
		void loadPage(target, token, 0);
	});

	async function loadPage(target: string, token: number, skip: number) {
		isLoadingList = true;
		try {
			const result = await ws.http('git:path-history', { projectId, filePath: target, limit: PAGE, skip });
			if (token !== listToken) return;
			commits = skip === 0 ? result.commits : [...commits, ...result.commits];
			repoPath = result.repoPath;
			hasMore = result.hasMore;
			if (skip === 0) {
				const wanted = fileHistoryState.commitHash;
				const initial = wanted && commits.some((commit) => commit.hash === wanted)
						? wanted
						: hasWorkingChanges ? WORKING : commits[0]?.hash ?? null;
				if (initial) select(initial, false);
			}
		} catch (err) {
			if (token !== listToken) return;
			debug.error('git', 'Failed to load path history:', err);
			showError('History Unavailable', err instanceof Error ? err.message : 'Unknown error');
		} finally {
			if (token === listToken) isLoadingList = false;
		}
	}

	let diffToken = 0;
	async function loadDiff() {
		const target = path;
		const which = selected;
		if (!target || !which) return;
		const token = ++diffToken;
		isLoadingDiff = true;
		diffIndex = 0;
		try {
			if (which === WORKING) {
				const files = await ws.http('git:diff-working', { projectId, filePath: target });
				if (token !== diffToken) return;
				diffs = files;
				commitBody = '';
			} else {
				const commit = commits.find((entry) => entry.hash === which);
				const narrowed = !wholeCommit && commit && commit.paths.length > 0;
				const result = await ws.http('git:diff-commit', {
					projectId,
					commitHash: which,
					repoPath,
					...(narrowed && { paths: commit.paths })
				});
				if (token !== diffToken) return;
				diffs = result.files;
				commitBody = result.body;
			}
		} catch (err) {
			if (token !== diffToken) return;
			diffs = [];
			debug.error('git', 'Failed to load history diff:', err);
			showError('Diff Unavailable', err instanceof Error ? err.message : 'Unknown error');
		} finally {
			if (token === diffToken) isLoadingDiff = false;
		}
	}

	function select(which: string, reveal = true) {
		selected = which;
		if (reveal) showDiffOnPhone = true;
		void loadDiff();
	}

	function toggleWholeCommit() {
		wholeCommit = !wholeCommit;
		void loadDiff();
	}

	async function copyHash(hash: string) {
		if (await copyText(hash)) showInfo('Copied', `Commit ${hash.slice(0, 7)} copied to clipboard`);
	}

	function formatDate(iso: string): string {
		const parsed = new Date(iso);
		return Number.isNaN(parsed.getTime()) ? iso : parsed.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
	}
</script>

<Modal
	isOpen={!!path}
	onClose={closeFileHistory}
	bare
	closable
	mobileFullscreen
	className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 shadow-2xl w-full max-w-[95vw] md:max-w-[1200px] h-[85vh] flex flex-col overflow-hidden"
>
	<div class="flex items-center justify-between gap-2 border-b border-slate-200 px-3 py-2 md:px-4 dark:border-slate-800 shrink-0">
		{#if showDiffOnPhone}
			<button
				type="button"
				class="md:hidden flex cursor-pointer rounded-lg border-none bg-transparent p-1.5 text-slate-500 hover:bg-violet-500/10"
				onclick={() => (showDiffOnPhone = false)}
				title="Back to the commit list"
				aria-label="Back to the commit list"
			>
				<Icon name="lucide:chevron-left" class="w-4 h-4" />
			</button>
		{/if}
		<div class="min-w-0 flex-1">
			<h2 class="truncate text-sm font-bold text-slate-900 md:text-base dark:text-slate-100">History of {name}</h2>
			<p class="truncate text-3xs text-slate-500 dark:text-slate-400" title={path}>{path}</p>
		</div>
		<button
			type="button"
			class="flex cursor-pointer rounded-lg border-none bg-transparent p-1.5 text-slate-500 transition-colors hover:bg-violet-500/10 hover:text-slate-900 dark:hover:text-slate-100"
			onclick={closeFileHistory}
			title="Close"
			aria-label="Close"
		>
			<Icon name="lucide:x" class="w-4 h-4 md:w-5 md:h-5" />
		</button>
	</div>

	<div class="flex min-h-0 flex-1">
		<!-- Commit list -->
		<div class="min-h-0 w-full flex-col overflow-y-auto border-slate-200 md:flex md:w-80 md:shrink-0 md:border-r dark:border-slate-800 {showDiffOnPhone ? 'hidden' : 'flex'}">
			{#if hasWorkingChanges}
				<button
					type="button"
					class="flex w-full items-start gap-2.5 border-none border-b border-slate-100 px-3 py-2 text-left cursor-pointer transition-colors dark:border-slate-800/60 {selected === WORKING ? 'bg-violet-500/10' : 'bg-transparent hover:bg-slate-100 dark:hover:bg-slate-800/60'}"
					onclick={() => select(WORKING)}
				>
					<Icon name="lucide:pencil-line" class="mt-0.5 w-4 h-4 shrink-0 text-amber-500" />
					<div class="min-w-0 flex-1">
						<p class="truncate text-xs font-medium text-slate-800 dark:text-slate-100">Uncommitted changes</p>
						<p class="truncate text-3xs text-slate-500 dark:text-slate-400">Not in any commit yet</p>
					</div>
				</button>
			{/if}
			{#each commits as commit (commit.hash)}
				<button
					type="button"
					class="flex w-full items-start gap-2.5 border-none border-b border-slate-100 px-3 py-2 text-left cursor-pointer transition-colors dark:border-slate-800/60 {selected === commit.hash ? 'bg-violet-500/10' : 'bg-transparent hover:bg-slate-100 dark:hover:bg-slate-800/60'}"
					onclick={() => select(commit.hash)}
				>
					<Icon name="lucide:git-commit-horizontal" class="mt-0.5 w-4 h-4 shrink-0 text-slate-400 dark:text-slate-500" />
					<div class="min-w-0 flex-1">
						<p class="truncate text-xs font-medium text-slate-800 dark:text-slate-100" title={commit.message}>{commit.message || '—'}</p>
						<p class="truncate text-3xs text-slate-500 dark:text-slate-400" title="{commit.authorEmail} · {formatDate(commit.date)}">
							{commit.author} · {relativeTime(commit.date)} · <span class="font-mono">{commit.hashShort}</span>
						</p>
					</div>
				</button>
			{/each}
			{#if isLoadingList}
				<div class="flex justify-center py-4">
					<div class="h-5 w-5 animate-spin rounded-full border-2 border-slate-200 border-t-violet-600 dark:border-slate-700"></div>
				</div>
			{:else if commits.length === 0 && !hasWorkingChanges}
				<div class="flex flex-1 flex-col items-center justify-center gap-2 px-4 py-10 text-center text-slate-500 dark:text-slate-400">
					<Icon name="lucide:history" class="w-8 h-8 opacity-50" />
					<p class="text-xs">No commit has changed this path yet.</p>
				</div>
			{:else if hasMore && path}
				<button
					type="button"
					class="mx-3 my-2 rounded-md border-none bg-slate-100 px-3 py-1.5 text-xs font-medium text-slate-600 cursor-pointer hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700"
					onclick={() => path && loadPage(path, listToken, commits.length)}
				>
					Load more
				</button>
			{/if}
		</div>

		<!-- The selected change -->
		<div class="min-h-0 min-w-0 flex-1 flex-col md:flex {showDiffOnPhone ? 'flex' : 'hidden'}">
			{#if selectedCommit}
				<div class="shrink-0 border-b border-slate-200 px-3 py-2 dark:border-slate-800">
					<div class="flex items-start gap-2">
						<div class="min-w-0 flex-1">
							<p class="text-xs font-semibold text-slate-900 dark:text-slate-100 break-words">{selectedCommit.message}</p>
							<p class="mt-0.5 text-3xs text-slate-500 dark:text-slate-400">
								{selectedCommit.author} &lt;{selectedCommit.authorEmail}&gt; · {formatDate(selectedCommit.date)}
							</p>
						</div>
						<button
							type="button"
							class="flex shrink-0 items-center gap-1 rounded-md border-none bg-transparent px-1.5 py-1 font-mono text-3xs text-slate-500 cursor-pointer hover:bg-slate-100 hover:text-slate-800 dark:hover:bg-slate-800 dark:hover:text-slate-200"
							onclick={() => copyHash(selectedCommit.hash)}
							title="Copy commit hash"
						>
							<Icon name="lucide:copy" class="w-3 h-3" />
							{selectedCommit.hashShort}
						</button>
						<button
							type="button"
							class="shrink-0 rounded-md border-none px-2 py-1 text-3xs font-medium cursor-pointer transition-colors {wholeCommit ? 'bg-violet-500/15 text-violet-700 dark:text-violet-300' : 'bg-slate-100 text-slate-600 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700'}"
							onclick={toggleWholeCommit}
							title={wholeCommit ? 'Show only this path' : 'Show every file this commit changed'}
							aria-pressed={wholeCommit}
						>
							Whole commit
						</button>
					</div>
					{#if commitBody}
						<pre class="mt-1.5 max-h-24 overflow-y-auto whitespace-pre-wrap font-sans text-3xs text-slate-600 dark:text-slate-300">{commitBody}</pre>
					{/if}
				</div>
			{/if}
			<div class="min-h-0 flex-1">
				{#if selected}
					<DiffViewer
						diff={diffs[diffIndex] ?? null}
						{diffs}
						isLoading={isLoadingDiff}
						selectedFileIndex={diffIndex}
						onSelectFile={(index) => (diffIndex = index)}
					/>
				{:else if !isLoadingList}
					<div class="flex h-full items-center justify-center text-xs text-slate-500 dark:text-slate-400">
						Select a commit to see what it changed.
					</div>
				{/if}
			</div>
		</div>
	</div>
</Modal>
