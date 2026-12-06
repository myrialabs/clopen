<script lang="ts">
	/**
	 * Merging a pull request.
	 *
	 * The most outward-facing action this surface has: it changes what is on the
	 * default branch for everyone watching the repository. So it is a modal with
	 * an explicit method choice and an explicit confirm, never a button that
	 * merges on click.
	 *
	 * Only the methods the REPOSITORY allows are offered. A repo can disable
	 * squash or rebase, and offering a disabled one produces a 405 at the exact
	 * moment the user has committed to the action.
	 *
	 * The commit is exactly what the two fields show. They start filled, in
	 * plain sight, and whatever they hold when Merge is pressed is what is sent —
	 * an emptied description included. Nothing is substituted behind the user's
	 * back, which is why the "use the commit list instead" choice is a button
	 * that writes into the field rather than a fallback applied on send.
	 *
	 * Cleanup afterwards is opt-in and reported line by line, because every
	 * part of it deletes something.
	 */
	import { untrack } from 'svelte';
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import Modal from '$frontend/components/common/overlay/Modal.svelte';
	import { hostItemsStore } from '$frontend/stores/features/git-hosting-items.svelte';
	import { gitHostingStore } from '$frontend/stores/features/git-hosting.svelte';
	import { MERGE_METHOD_LABELS } from '$shared/types/git-hosting';
	import type {
		CheckRun,
		CommitRef,
		MergeCleanupStep,
		MergeMethod,
		PullRequestLocalState,
		HostItemDetail
	} from '$shared/types/git-hosting';

	interface Props {
		isOpen: boolean;
		item: HostItemDetail;
		onClose: () => void;
	}

	let { isOpen = $bindable(), item, onClose }: Props = $props();

	const mergeability = $derived(item.mergeability ?? null);
	const methods = $derived<MergeMethod[]>(mergeability?.allowedMethods ?? ['merge']);
	const head = $derived(item.headBranch ?? '');
	const base = $derived(item.baseBranch ?? '');

	let method = $state<MergeMethod>('merge');
	let title = $state('');
	let message = $state('');
	/** Edited by hand — switching method then leaves the field alone. */
	let titleEdited = $state(false);
	let messageEdited = $state(false);

	let commits = $state<CommitRef[]>([]);
	let checks = $state<CheckRun[]>([]);
	let local = $state<PullRequestLocalState | null>(null);
	let isLoadingSummary = $state(false);

	let deleteRemoteBranch = $state(false);
	let cleanUpLocal = $state(false);

	let phase = $state<'form' | 'cleaning' | 'done'>('form');
	let steps = $state<MergeCleanupStep[]>([]);

	const hasCommit = $derived(method !== 'rebase');
	const canSubmit = $derived(!hostItemsStore.isMerging && (!hasCommit || title.trim().length > 0));

	/** A fork's head is deletable only when that fork is where this project pushes. */
	const canDeleteRemote = $derived(
		!!head
			&& (!item.isCrossRepository || (!!item.headRepo && item.headRepo === gitHostingStore.repo?.push.locator))
			&& gitHostingStore.capabilities?.deleteBranch === true
	);
	const canCleanUpLocal = $derived(!!head && !!base && local?.branchExists === true);

	/**
	 * CI on the head commit, one entry per workflow.
	 *
	 * A workflow re-run leaves its earlier runs in the list; the newest is the
	 * one that counts, and the list arrives newest first.
	 */
	const checkSummary = $derived.by(() => {
		const latest = new Map<string, CheckRun>();
		for (const run of checks) if (!latest.has(run.name)) latest.set(run.name, run);
		const runs = [...latest.values()];
		const failing = runs.filter((run) => run.status === 'failure' || run.status === 'cancelled').length;
		const pending = runs.filter((run) => run.status === 'queued' || run.status === 'running').length;
		return { total: runs.length, failing, pending };
	});

	/** What each method writes into an untouched field, the way GitHub seeds it. */
	function seedTitle(next: MergeMethod): string {
		if (next === 'merge') return `Merge pull request #${item.identifier}${head ? ` from ${head}` : ''}`;
		return `${item.title} (#${item.identifier})`;
	}

	/**
	 * What an untouched description starts as, the way GitHub seeds it: a squash
	 * of one commit carries that commit's body, a squash of several lists them.
	 * Before the commits have loaded it falls back to the list-free default.
	 */
	function seedMessage(next: MergeMethod): string {
		if (next === 'merge') return item.title;
		if (commits.length === 1) return commitBody();
		if (commits.length > 1) return commitList();
		return '';
	}

	/** The single commit's message below its subject. */
	function commitBody(): string {
		return commits[0]?.body?.trim() ?? '';
	}

	/** Oldest first, the order the commits were made in. */
	function commitList(): string {
		return [...commits].reverse().map((commit) => `* ${commit.subject}`).join('\n');
	}

	// Seeded once per opening. `item` refreshes after the merge lands, and
	// re-seeding then would rewrite the form under the result screen.
	$effect(() => {
		if (!isOpen) return;
		untrack(() => {
			// Squash is the common house style, so it is preselected when the
			// repository allows it — but only as a default the user can see and change.
			method = methods.includes('squash') ? 'squash' : methods[0];
			title = seedTitle(method);
			message = seedMessage(method);
			titleEdited = false;
			messageEdited = false;
			deleteRemoteBranch = false;
			cleanUpLocal = false;
			phase = 'form';
			steps = [];
			commits = [];
			checks = [];
			local = null;
			void loadSummary();
		});
	});

	async function loadSummary() {
		isLoadingSummary = true;
		try {
			const summary = await hostItemsStore.mergeSummary();
			commits = summary.commits;
			checks = summary.checks;
			local = summary.local;
			// Seeded again now the commits are known, unless already edited.
			if (!messageEdited) message = seedMessage(method);
		} finally {
			isLoadingSummary = false;
		}
	}

	function selectMethod(next: MergeMethod) {
		method = next;
		if (!titleEdited) title = seedTitle(next);
		if (!messageEdited) message = seedMessage(next);
	}

	function useMessage(next: string) {
		message = next;
		messageEdited = true;
	}

	async function merge() {
		if (!canSubmit) return;
		// Captured first: `item` refreshes underneath once the merge lands.
		const id = item.id;
		const merged = await hostItemsStore.mergePullRequest(method, hasCommit ? { title, message } : undefined);
		if (!merged) return;

		const wantsCleanup = (canDeleteRemote && deleteRemoteBranch) || (canCleanUpLocal && cleanUpLocal);
		if (!wantsCleanup) {
			onClose();
			return;
		}

		phase = 'cleaning';
		steps = await hostItemsStore.cleanUpAfterMerge(id, {
			deleteRemoteBranch: canDeleteRemote && deleteRemoteBranch,
			cleanUpLocal: canCleanUpLocal && cleanUpLocal
		});
		phase = 'done';
	}

	function handleKeydown(event: KeyboardEvent) {
		if (phase !== 'form' || event.key !== 'Enter' || !(event.metaKey || event.ctrlKey)) return;
		event.preventDefault();
		void merge();
	}

	const STEP_ICONS = {
		done: { icon: 'lucide:circle-check', class: 'text-green-600 dark:text-green-400' },
		skipped: { icon: 'lucide:circle-minus', class: 'text-slate-400' },
		failed: { icon: 'lucide:circle-x', class: 'text-red-600 dark:text-red-400' }
	} as const;
</script>

<Modal
	bind:isOpen
	onClose={hostItemsStore.isMerging || phase === 'cleaning' ? () => {} : onClose}
	title={phase === 'form' ? 'Merge pull request' : 'Pull request merged'}
	size="lg"
>
	{#snippet children()}
		{#if phase !== 'form'}
			<div class="flex flex-col gap-4">
				<p class="text-sm text-slate-700 dark:text-slate-300 m-0">
					#{item.identifier} — {item.title}
				</p>
				{#if phase === 'cleaning'}
					<div class="flex items-center gap-2 text-sm text-slate-600 dark:text-slate-400">
						<Icon name="lucide:loader-circle" class="w-4 h-4 animate-spin" />
						Cleaning up…
					</div>
				{:else}
					<ul class="flex flex-col gap-2 m-0 p-0 list-none">
						{#each steps as step, index (index)}
							<li class="flex items-start gap-2">
								<Icon name={STEP_ICONS[step.status].icon} class="w-4 h-4 mt-0.5 shrink-0 {STEP_ICONS[step.status].class}" />
								<div class="min-w-0">
									<p class="text-sm text-slate-800 dark:text-slate-200 m-0">{step.label}</p>
									{#if step.detail}
										<p class="text-xs text-slate-500 dark:text-slate-400 m-0 break-words">{step.detail}</p>
									{/if}
								</div>
							</li>
						{/each}
					</ul>
				{/if}
			</div>
		{:else}
			<!-- svelte-ignore a11y_no_static_element_interactions -->
			<div class="flex flex-col gap-4" onkeydown={handleKeydown}>
				<div class="flex flex-col gap-1.5">
					<p class="text-sm text-slate-700 dark:text-slate-300 m-0">
						#{item.identifier} — {item.title}
					</p>
					<div class="flex items-center gap-x-3 gap-y-1 flex-wrap text-xs text-slate-500 dark:text-slate-400">
						{#if head && base}
							<span>
								{#if isLoadingSummary}
									Merging
								{:else}
									Merging {commits.length} commit{commits.length === 1 ? '' : 's'}
								{/if}
								from <span class="font-mono text-slate-700 dark:text-slate-300">{head}</span>
								into <span class="font-mono text-slate-700 dark:text-slate-300">{base}</span>
							</span>
						{/if}
						{#if isLoadingSummary}
							<Icon name="lucide:loader-circle" class="w-3.5 h-3.5 animate-spin" />
						{:else if checkSummary.total > 0}
							{#if checkSummary.failing > 0}
								<span class="flex items-center gap-1 text-red-600 dark:text-red-400">
									<Icon name="lucide:circle-x" class="w-3.5 h-3.5" />
									{checkSummary.failing} of {checkSummary.total} check{checkSummary.total === 1 ? '' : 's'} failing
								</span>
							{:else if checkSummary.pending > 0}
								<span class="flex items-center gap-1 text-amber-600 dark:text-amber-400">
									<Icon name="lucide:circle-dashed" class="w-3.5 h-3.5" />
									{checkSummary.pending} of {checkSummary.total} check{checkSummary.total === 1 ? '' : 's'} still running
								</span>
							{:else}
								<span class="flex items-center gap-1 text-green-600 dark:text-green-400">
									<Icon name="lucide:circle-check" class="w-3.5 h-3.5" />
									{checkSummary.total === 1 ? 'The check passed' : `All ${checkSummary.total} checks passed`}
								</span>
							{/if}
						{/if}
					</div>
				</div>

				{#if mergeability?.mergeable === false}
					<div class="flex items-start gap-2 p-3 rounded-lg border border-amber-500/40 bg-amber-500/10">
						<Icon name="lucide:triangle-alert" class="w-4 h-4 mt-0.5 shrink-0 text-amber-600 dark:text-amber-400" />
						<p class="text-xs text-amber-800 dark:text-amber-300 m-0">
							The provider reports this branch as <strong class="font-semibold">{mergeability.state}</strong>
							and will refuse the merge. Resolve that first — usually a conflict, a failing required
							check, or a missing review.
						</p>
					</div>
				{:else if mergeability?.mergeable === null}
					<div class="flex items-start gap-2 p-3 rounded-lg border border-slate-300 dark:border-slate-700">
						<Icon name="lucide:loader-circle" class="w-4 h-4 mt-0.5 shrink-0 text-slate-400 animate-spin" />
						<p class="text-xs text-slate-600 dark:text-slate-400 m-0">
							Mergeability is still being computed. You can try anyway — it is worked out on
							demand, and the merge itself will say if it cannot proceed.
						</p>
					</div>
				{/if}

				<fieldset class="flex flex-col gap-1.5 m-0 p-0 border-none">
					<legend class="text-xs font-medium text-slate-700 dark:text-slate-300 mb-1 p-0">Method</legend>
					{#each methods as option (option)}
						<label class="flex items-center gap-2.5 px-3 h-10 rounded-lg border cursor-pointer transition-colors duration-150
							{method === option
								? 'border-violet-500/50 bg-violet-500/10'
								: 'border-slate-200 dark:border-slate-800 hover:bg-violet-500/5'}">
							<input
								type="radio"
								class="w-4 h-4 accent-violet-600 cursor-pointer"
								checked={method === option}
								onchange={() => selectMethod(option)}
							/>
							<span class="text-sm text-slate-800 dark:text-slate-200">{MERGE_METHOD_LABELS[option]}</span>
						</label>
					{/each}
				</fieldset>

				{#if hasCommit}
					<label class="flex flex-col gap-1.5">
						<span class="text-xs font-medium text-slate-700 dark:text-slate-300">Commit title</span>
						<input
							type="text"
							class="w-full h-9 px-3 text-sm bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100 focus:outline-none focus:border-violet-500"
							value={title}
							oninput={(event) => {
								title = event.currentTarget.value;
								titleEdited = true;
							}}
						/>
					</label>

					<div class="flex flex-col gap-1.5">
						<div class="flex items-center gap-2">
							<label for="merge-commit-message" class="flex-1 text-xs font-medium text-slate-700 dark:text-slate-300">
								Extended description
							</label>
							<!-- Each writes into the field, visibly. Nothing is swapped in on send. -->
							<div class="flex items-center gap-1">
								<button
									type="button"
									class="px-2 py-0.5 text-2xs bg-transparent border border-slate-200 dark:border-slate-700 rounded text-slate-600 dark:text-slate-400 cursor-pointer hover:border-violet-500/50 hover:text-violet-600 dark:hover:text-violet-400 disabled:opacity-50 disabled:cursor-not-allowed"
									disabled={!item.body.trim()}
									title={item.body.trim() ? 'Replace with the pull request description' : 'The pull request has no description'}
									onclick={() => useMessage(item.body.trim())}
								>
									PR description
								</button>
								<button
									type="button"
									class="px-2 py-0.5 text-2xs bg-transparent border border-slate-200 dark:border-slate-700 rounded text-slate-600 dark:text-slate-400 cursor-pointer hover:border-violet-500/50 hover:text-violet-600 dark:hover:text-violet-400 disabled:opacity-50 disabled:cursor-not-allowed"
									disabled={commits.length !== 1 || !commitBody()}
									title={commits.length === 1 ? 'Replace with the commit message body' : 'Only available when the pull request has a single commit'}
									onclick={() => useMessage(commitBody())}
								>
									Commit body
								</button>
								<button
									type="button"
									class="px-2 py-0.5 text-2xs bg-transparent border border-slate-200 dark:border-slate-700 rounded text-slate-600 dark:text-slate-400 cursor-pointer hover:border-violet-500/50 hover:text-violet-600 dark:hover:text-violet-400 disabled:opacity-50 disabled:cursor-not-allowed"
									disabled={commits.length === 0}
									title="Replace with one line per commit"
									onclick={() => useMessage(commitList())}
								>
									Commit list
								</button>
								<button
									type="button"
									class="px-2 py-0.5 text-2xs bg-transparent border border-slate-200 dark:border-slate-700 rounded text-slate-600 dark:text-slate-400 cursor-pointer hover:border-violet-500/50 hover:text-violet-600 dark:hover:text-violet-400 disabled:opacity-50 disabled:cursor-not-allowed"
									disabled={!message}
									onclick={() => useMessage('')}
								>
									Clear
								</button>
							</div>
						</div>
						<textarea
							id="merge-commit-message"
							rows="8"
							class="w-full px-3 py-2 text-sm leading-relaxed bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100 resize-y focus:outline-none focus:border-violet-500"
							placeholder="Optional. Sent exactly as written — left empty, the commit has no description."
							value={message}
							oninput={(event) => {
								message = event.currentTarget.value;
								messageEdited = true;
							}}
						></textarea>
					</div>
				{:else}
					<p class="text-xs text-slate-500 dark:text-slate-400 m-0">
						A rebase replays the branch's own commits, so there is no merge commit to title or describe.
					</p>
				{/if}

				{#if canDeleteRemote || canCleanUpLocal}
					<fieldset class="flex flex-col gap-2 m-0 p-0 border-none">
						<legend class="text-xs font-medium text-slate-700 dark:text-slate-300 mb-1 p-0">After merging</legend>
						{#if canDeleteRemote}
							<label class="flex items-start gap-2 cursor-pointer">
								<input
									type="checkbox"
									class="w-4 h-4 mt-0.5 accent-violet-600 cursor-pointer"
									checked={deleteRemoteBranch}
									onchange={(event) => (deleteRemoteBranch = event.currentTarget.checked)}
								/>
								<span class="text-xs text-slate-700 dark:text-slate-300">
									Delete <span class="font-mono">{head}</span> on the remote
								</span>
							</label>
						{/if}
						{#if canCleanUpLocal && local}
							<label class="flex items-start gap-2 cursor-pointer">
								<input
									type="checkbox"
									class="w-4 h-4 mt-0.5 accent-violet-600 cursor-pointer"
									checked={cleanUpLocal}
									onchange={(event) => (cleanUpLocal = event.currentTarget.checked)}
								/>
								<span class="flex flex-col gap-0.5 text-xs text-slate-700 dark:text-slate-300">
									<span>
										{#if local.isCurrent}Switch this workspace to <span class="font-mono">{base}</span>, update it{:else}Update <span class="font-mono">{base}</span>{/if}
										and delete the local <span class="font-mono">{head}</span>
									</span>
									{#if local.isCurrent && local.hasChanges}
										<span class="text-amber-700 dark:text-amber-400">
											{head} has uncommitted changes, so this workspace will stay on it.
										</span>
									{:else if !local.matchesHead}
										<span class="text-amber-700 dark:text-amber-400">
											The local {head} is not at the merged commit, so it will be kept.
										</span>
									{:else}
										<span class="text-slate-500 dark:text-slate-400">
											Fast-forward only. The local branch is at the merged commit, so nothing is lost.
										</span>
									{/if}
								</span>
							</label>
						{/if}
					</fieldset>
				{/if}
			</div>
		{/if}
	{/snippet}

	{#snippet footer()}
		<div class="flex items-center justify-end gap-2">
			{#if phase === 'form'}
				<span class="mr-auto hidden sm:inline text-2xs text-slate-400 dark:text-slate-500">
					⌘/Ctrl + Enter to merge
				</span>
				<button
					type="button"
					class="h-9 px-3.5 text-sm font-medium bg-transparent border border-slate-300 dark:border-slate-600 rounded-lg text-slate-700 dark:text-slate-300 cursor-pointer hover:bg-violet-500/10 disabled:opacity-50 disabled:cursor-not-allowed"
					disabled={hostItemsStore.isMerging}
					onclick={onClose}
				>
					Cancel
				</button>
				<button
					type="button"
					class="flex items-center gap-1.5 h-9 px-3.5 text-sm font-semibold bg-violet-600 hover:bg-violet-700 border-none rounded-lg text-white cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
					disabled={!canSubmit}
					onclick={merge}
				>
					{#if hostItemsStore.isMerging}
						<Icon name="lucide:loader-circle" class="w-4 h-4 animate-spin" />
					{:else}
						<Icon name="lucide:git-merge" class="w-4 h-4" />
					{/if}
					{MERGE_METHOD_LABELS[method]}
				</button>
			{:else}
				<button
					type="button"
					class="h-9 px-3.5 text-sm font-semibold bg-violet-600 hover:bg-violet-700 border-none rounded-lg text-white cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
					disabled={phase === 'cleaning'}
					onclick={onClose}
				>
					Done
				</button>
			{/if}
		</div>
	{/snippet}
</Modal>
