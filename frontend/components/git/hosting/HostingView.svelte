<script lang="ts">
	/**
	 * The Git panel's host view — named after the service the repository's
	 * remote lives on (GitHub, GitLab, …).
	 *
	 * Chrome, top to bottom, because this is a column the width of the Git
	 * panel:
	 *   1. Which repository, through which account — and, in the fork
	 *      workflow, that items come from the parent. One line; it opens the
	 *      repository settings, where either can be pinned.
	 *   2. PRs / Issues, which slice, filters, refresh, new.
	 *   3. Search.
	 * Above the list, at most one line about the current branch, and only when
	 * it has something to say — its pull request, or that one could be opened.
	 * The default branch has nothing to say and gets nothing.
	 *
	 * Everything that is not "here are the items" — no remote on a service, no
	 * account, a sign-in that stopped working, a service Clopen cannot read
	 * items from yet — is one empty state with the one action that fixes it.
	 */
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import ProviderMark from '$frontend/components/common/display/ProviderMark.svelte';
	import ItemList from '$frontend/components/git/hosting/items/ItemList.svelte';
	import ListToolbar from '$frontend/components/git/hosting/items/ListToolbar.svelte';
	import NewIssueModal from '$frontend/components/git/hosting/items/NewIssueModal.svelte';
	import RepoHostingSettingsModal from './RepoHostingSettingsModal.svelte';
	import { untrack } from 'svelte';
	import { hostItemsStore, type HostItemTab } from '$frontend/stores/features/git-hosting-items.svelte';
	import { gitHostingStore } from '$frontend/stores/features/git-hosting.svelte';
	import { openHostConnect } from '$frontend/stores/ui/host-connect.svelte';
	import type { HostItem } from '$shared/types/git-hosting';
	import type { IconName } from '$shared/types/ui/icons';

	interface Props {
		currentBranch: string | null;
		/** True when the current branch exists on the remote. */
		branchPushed: boolean;
		onCreatePullRequest: () => void;
		onPublish: () => void;
		/** Called after an item is opened, so a one-column panel can show it. */
		onItemOpened: () => void;
	}

	const { currentBranch, branchPushed, onCreatePullRequest, onPublish, onItemOpened }: Props = $props();

	let newIssueOpen = $state(false);
	let settingsOpen = $state(false);

	const repo = $derived(gitHostingStore.repo);
	const account = $derived(gitHostingStore.account);
	const provider = $derived(gitHostingStore.provider);
	const providerName = $derived(gitHostingStore.providerName ?? 'Git host');
	const noun = $derived(gitHostingStore.prNoun);
	const capabilities = $derived(gitHostingStore.capabilities);
	const problem = $derived(gitHostingStore.problem);
	const branchPr = $derived(currentBranch ? gitHostingStore.branchPrs[currentBranch] ?? null : null);
	const onDefaultBranch = $derived(!!currentBranch && currentBranch === repo?.home.defaultBranch);
	const forYou = $derived([...hostItemsStore.forYou.pulls, ...hostItemsStore.forYou.issues]);

	const checkState = $derived.by(() => {
		const current = gitHostingStore.currentChecks;
		if (!current || current.branch !== currentBranch || current.runs.length === 0) return null;
		// The newest run per name: a re-run that passed must not still read as failing.
		const latest = new Map<string, (typeof current.runs)[number]>();
		for (const run of current.runs) if (!latest.has(run.name)) latest.set(run.name, run);
		const runs = [...latest.values()];
		if (runs.some((run) => run.status === 'failure')) return { icon: 'lucide:circle-x' as IconName, class: 'text-rose-500', label: 'Checks failing' };
		if (runs.some((run) => run.status === 'running' || run.status === 'queued')) return { icon: 'lucide:circle-dot-dashed' as IconName, class: 'text-amber-500', label: 'Checks running' };
		return { icon: 'lucide:circle-check' as IconName, class: 'text-emerald-500', label: 'Checks passed' };
	});

	const KINDS: { id: HostItemTab; icon: IconName }[] = [
		{ id: 'pull-request', icon: 'lucide:git-pull-request' },
		{ id: 'issue', icon: 'lucide:circle-dot' }
	];

	/** A server to preselect when the service's own host is not the default one (Codeberg is Gitea). */
	const connectBaseUrl = $derived(
		problem?.kind === 'connect' && !['github.com', 'gitlab.com', 'bitbucket.org'].includes(problem.host) ? `https://${problem.host}` : ''
	);

	/** Which empty state, if any, stands in for the view. */
	const blocker = $derived.by(() => {
		if (!repo) return gitHostingStore.isLoading && !gitHostingStore.context ? 'loading' as const : 'no-remote' as const;
		if (problem?.kind === 'connect') return 'connect' as const;
		if (problem?.kind === 'sign-in') return 'sign-in' as const;
		if (!capabilities) return 'unsupported' as const;
		return null;
	});

	// Shown while there is something to show. The repository decides what that
	// is, so a different one — a pin, a changed remote — starts the lists over.
	const homeKey = $derived(blocker === null && repo ? `${repo.home.host}/${repo.home.locator}` : null);
	let shownKey: string | null = null;
	$effect(() => {
		const key = homeKey;
		if (!key) return;
		untrack(() => {
			if (shownKey !== null && shownKey !== key) hostItemsStore.repositoryChanged();
			shownKey = key;
			hostItemsStore.activate();
		});
		return () => hostItemsStore.deactivate();
	});

	function open(item: HostItem) {
		void hostItemsStore.select(item);
		onItemOpened();
	}

	function stateIcon(item: HostItem): { icon: IconName; class: string } {
		if (item.stateCategory === 'merged') return { icon: 'lucide:git-merge', class: 'text-violet-500' };
		if (item.stateCategory === 'draft') return { icon: 'lucide:git-pull-request-draft', class: 'text-slate-500' };
		if (item.stateCategory === 'closed') return { icon: item.kind === 'pull-request' ? 'lucide:git-pull-request-closed' : 'lucide:circle-check', class: 'text-slate-500' };
		return { icon: item.kind === 'pull-request' ? 'lucide:git-pull-request' : 'lucide:circle-dot', class: 'text-green-600 dark:text-green-400' };
	}

	function onListScroll(event: Event) {
		const el = event.currentTarget as HTMLElement;
		if (el.scrollHeight - el.scrollTop - el.clientHeight > 200) return;
		void hostItemsStore.loadMore();
	}

	const iconButton = 'flex items-center justify-center w-7 h-7 shrink-0 rounded-md bg-transparent border-none text-slate-500 dark:text-slate-400 cursor-pointer hover:bg-violet-500/10 hover:text-slate-800 dark:hover:text-slate-200';
</script>

{#snippet emptyState(title: string, body: string, action?: { label: string; onclick: () => void; busy?: boolean })}
	<div class="flex flex-col items-center justify-center gap-2 flex-1 px-6 py-10 text-center">
		{#if provider}<ProviderMark provider={provider} size="w-7 h-7" />{:else}<Icon name="lucide:cloud-upload" class="w-7 h-7 text-slate-300 dark:text-slate-700" />{/if}
		<p class="m-0 text-sm text-slate-700 dark:text-slate-300">{title}</p>
		<p class="m-0 max-w-64 text-xs text-slate-500">{body}</p>
		{#if action}
			<button
				type="button"
				class="mt-1 inline-flex items-center gap-1.5 h-8 px-3 text-xs font-semibold rounded-lg bg-violet-600 hover:bg-violet-700 text-white border-none cursor-pointer disabled:opacity-60"
				disabled={action.busy}
				onclick={action.onclick}
			>
				{#if action.busy}<Icon name="lucide:loader-circle" class="w-3.5 h-3.5 animate-spin" />{/if}
				{action.label}
			</button>
		{/if}
	</div>
{/snippet}

<!-- Which repository, through which account. One line, and the door to its settings. -->
{#snippet identity()}
	{#if repo}
		<button
			type="button"
			class="flex items-center gap-1.5 w-full h-8 px-3 shrink-0 text-left text-xs border-none border-b border-slate-200 dark:border-slate-800 bg-transparent cursor-pointer hover:bg-violet-500/5"
			onclick={() => (settingsOpen = true)}
			title="Repository settings"
		>
			<ProviderMark provider={repo.home.provider} size="w-3.5 h-3.5" />
			<span class="min-w-0 truncate font-mono text-slate-700 dark:text-slate-200">{repo.home.locator}</span>
			{#if repo.isFork}
				<span class="flex items-center gap-1 min-w-0 shrink text-slate-400" title="Your branches go to {repo.push.locator}">
					<Icon name="lucide:git-fork" class="w-3 h-3 shrink-0" />
					<span class="truncate font-mono">{repo.push.locator}</span>
				</span>
			{/if}
			<span class="flex-1"></span>
			{#if repo.source === 'pinned'}
				<Icon name="lucide:pin" class="w-3 h-3 shrink-0 text-violet-500" />
			{/if}
			{#if account}
				<span class="shrink-0 max-w-[40%] truncate text-slate-500">{account.login ? `@${account.login}` : account.label}</span>
			{/if}
			<Icon name="lucide:chevron-down" class="w-3 h-3 shrink-0 text-slate-400" />
		</button>
	{/if}
{/snippet}

<div class="flex-1 flex flex-col min-h-0">
	{@render identity()}
	{#if blocker === 'loading'}
		<div class="flex items-center justify-center flex-1"><Icon name="lucide:loader-circle" class="w-5 h-5 text-slate-400 animate-spin" /></div>
	{:else if blocker === 'no-remote'}
		{@render emptyState('Not on a server yet', 'Publish this repository — it is created and pushed for you.', { label: 'Publish repository', onclick: onPublish })}
	{:else if blocker === 'connect'}
		{@render emptyState(`Connect ${providerName}`, `See pull requests, issues and CI for ${repo?.home.locator ?? 'this repository'}.`, {
			label: `Connect ${providerName}`,
			onclick: () => openHostConnect({ provider, ...(connectBaseUrl && { baseUrl: connectBaseUrl }) })
		})}
	{:else if blocker === 'sign-in'}
		{@render emptyState(`Sign in to ${providerName} again`, problem?.kind === 'sign-in' && problem.detail ? problem.detail : 'The stored sign-in no longer works.', {
			label: 'Sign in again',
			onclick: () => openHostConnect({ provider, accountId: account?.accountId })
		})}
	{:else if blocker === 'unsupported'}
		{@render emptyState(
			`${providerName} issues aren't supported yet`,
			'Pushing, publishing and CI work. Open issues and pull requests on the web.',
			repo?.home.links ? { label: `Open on ${providerName}`, onclick: () => window.open(repo!.home.links!.repo, '_blank', 'noopener,noreferrer') } : undefined
		)}
	{:else}
		<ListToolbar>
			{#snippet leading()}
				<div class="flex shrink-0 p-0.5 rounded-md bg-slate-100 dark:bg-slate-800">
					{#each KINDS as kind (kind.id)}
						<button
							type="button"
							class="flex items-center gap-1 h-6 px-1.5 text-xs rounded border-none cursor-pointer
								{hostItemsStore.tab === kind.id ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-sm' : 'bg-transparent text-slate-500'}"
							onclick={() => void hostItemsStore.setTab(kind.id)}
							title={kind.id === 'issue' ? 'Issues' : `${noun.long[0]!.toUpperCase()}${noun.long.slice(1)}s`}
						>
							<Icon name={kind.icon} class="w-3.5 h-3.5" />
							<!-- Names only when the column has room for them and every icon. -->
							<span class="hidden @[22rem]:inline">{kind.id === 'issue' ? 'Issues' : `${noun.short}s`}</span>
						</button>
					{/each}
				</div>
			{/snippet}
			{#snippet trailing()}
				{#if hostItemsStore.tab === 'issue' ? capabilities?.createIssue : capabilities?.createPullRequest}
					<button
						type="button"
						class={iconButton}
						onclick={() => (hostItemsStore.tab === 'issue' ? (newIssueOpen = true) : onCreatePullRequest())}
						title={hostItemsStore.tab === 'issue' ? 'New issue' : `New ${noun.long}`}
					>
						<Icon name="lucide:plus" class="w-4 h-4" />
					</button>
				{/if}
			{/snippet}
		</ListToolbar>

		<div class="flex-1 min-h-0 overflow-y-auto" onscroll={onListScroll}>
			<!-- The current branch, only when it has something to say. -->
			{#if branchPr}
				<button
					type="button"
					class="flex items-center gap-2 w-full px-3 py-1.5 text-left border-none border-b border-slate-100 dark:border-slate-800 bg-green-500/5 hover:bg-green-500/10 cursor-pointer"
					onclick={() => open(branchPr)}
					title={branchPr.title}
				>
					<Icon name="lucide:git-branch" class="w-3.5 h-3.5 shrink-0 text-slate-400" />
					<span class="text-xs font-mono text-slate-600 dark:text-slate-300 truncate max-w-[40%]">{currentBranch}</span>
					<span class="flex-1 min-w-0 text-xs text-slate-700 dark:text-slate-200 truncate"><span class="font-mono text-green-600 dark:text-green-400">#{branchPr.identifier}</span> {branchPr.title}</span>
					{#if checkState}<Icon name={checkState.icon} class="w-3.5 h-3.5 shrink-0 {checkState.class}" />{/if}
				</button>
			{:else if currentBranch && !onDefaultBranch && capabilities?.createPullRequest}
				<button
					type="button"
					class="flex items-center gap-2 w-full px-3 py-1.5 text-left text-xs border-none border-b border-slate-100 dark:border-slate-800 bg-transparent text-slate-600 dark:text-slate-300 hover:bg-violet-500/5 hover:text-violet-600 cursor-pointer"
					onclick={onCreatePullRequest}
				>
					<Icon name="lucide:git-pull-request-create" class="w-3.5 h-3.5 shrink-0" />
					<span class="flex-1 min-w-0 truncate">
						{branchPushed ? 'Open' : 'Push and open'} a {noun.long} for <span class="font-mono">{currentBranch}</span>
					</span>
					{#if checkState}<Icon name={checkState.icon} class="w-3.5 h-3.5 shrink-0 {checkState.class}" />{/if}
				</button>
			{/if}

			{#if forYou.length > 0 && hostItemsStore.filters.state === 'open' && !hostItemsStore.search}
				<!-- A shaded block of its own with a heading, and the full list gets a
				     heading too: two lists of the same items read as one without them. -->
				<details class="group bg-violet-500/[0.04] dark:bg-violet-500/[0.06] border-b-4 border-slate-100 dark:border-slate-800/80" open>
					<summary class="flex items-center gap-1 px-3 py-1.5 text-3xs font-semibold uppercase tracking-wide text-violet-600/80 dark:text-violet-400/80 cursor-pointer list-none">
						<Icon name="lucide:chevron-right" class="w-3 h-3 transition-transform group-open:rotate-90" />
						For you · {forYou.length}
					</summary>
					<div class="pb-1">
						{#each forYou as item (`${item.kind}-${item.id}`)}
							{@const style = stateIcon(item)}
							<button
								type="button"
								class="flex items-center gap-2 w-full px-3 py-1 text-left border-none cursor-pointer {hostItemsStore.selectedId === item.id ? 'bg-violet-500/10' : 'bg-transparent hover:bg-slate-100 dark:hover:bg-slate-800/60'}"
								onclick={() => open(item)}
								title={item.title}
							>
								<Icon name={style.icon} class="w-3.5 h-3.5 shrink-0 {style.class}" />
								<span class="flex-1 min-w-0 text-xs text-slate-700 dark:text-slate-200 truncate">{item.title}</span>
								<span class="shrink-0 text-3xs font-mono text-slate-400">#{item.identifier}</span>
							</button>
						{/each}
					</div>
				</details>
			{/if}

			{#if hostItemsStore.isLoadingItems && hostItemsStore.items.length === 0}
				<div class="flex items-center justify-center py-8"><Icon name="lucide:loader-circle" class="w-5 h-5 text-slate-400 animate-spin" /></div>
			{:else if hostItemsStore.error}
				<div class="flex flex-col items-center gap-2 px-6 py-8 text-center">
					<Icon name="lucide:triangle-alert" class="w-6 h-6 text-amber-500" />
					<p class="m-0 text-xs text-slate-600 dark:text-slate-300">{hostItemsStore.error}</p>
				</div>
			{:else}
				<!-- A filter or search change keeps the current rows, dimmed, until
				     the answer arrives — emptying them would flicker on every keystroke. -->
				{#if forYou.length > 0 && hostItemsStore.filters.state === 'open' && !hostItemsStore.search}
					<div class="px-3 pt-2 pb-1 text-3xs font-semibold uppercase tracking-wide text-slate-500">
						All {hostItemsStore.tab === 'issue' ? 'issues' : `${noun.short}s`}
					</div>
				{/if}
				<div class="transition-opacity duration-150 {hostItemsStore.isLoadingItems ? 'opacity-50 pointer-events-none' : ''}">
					<ItemList onOpen={onItemOpened} />
				</div>
				{#if hostItemsStore.isLoadingMore}
					<div class="flex items-center justify-center gap-2 py-3 text-xs text-slate-500"><Icon name="lucide:loader-circle" class="w-3.5 h-3.5 animate-spin" />Loading more…</div>
				{/if}
			{/if}
		</div>
	{/if}
</div>

<NewIssueModal bind:isOpen={newIssueOpen} onClose={() => (newIssueOpen = false)} />
<RepoHostingSettingsModal isOpen={settingsOpen} onClose={() => (settingsOpen = false)} />
