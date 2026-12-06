<script lang="ts">
	/**
	 * What opening an item does, for this project: branch naming, and the two
	 * optional transitions.
	 *
	 * Both transitions default to "Do nothing" and the copy says so out loud.
	 * Moving someone else's ticket is visible to their whole team, and an
	 * integration that starts doing it because it was installed is one people
	 * disconnect.
	 */
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import { hostItemsStore } from '$frontend/stores/features/git-hosting-items.svelte';
	import { gitHostingStore } from '$frontend/stores/features/git-hosting.svelte';
	import { DEFAULT_BRANCH_TEMPLATE } from '$shared/types/git-hosting';
	import type { RepoBehaviour, HostItemStateOption } from '$shared/types/git-hosting';

	// Lives in the Git panel's Repository settings, for the project on screen.

	const repo = $derived(gitHostingStore.repo);
	const config = $derived(repo?.behaviour ?? null);
	const homeLocator = $derived(repo?.home.locator ?? null);

	let branchTemplate = $state('');
	let onOpen = $state<string>('');
	let onPrOpen = $state<string>('');
	let states = $state<HostItemStateOption[]>([]);
	let saving = $state(false);
	let saved = $state(false);

	// Seeded from the stored behaviour rather than bound to it: this form is a draft until
	// Save, so typing a template must not rename branches mid-edit.
	$effect(() => {
		const current = config;
		if (!current) return;
		branchTemplate = current.branchTemplate;
		onOpen = current.transitionOnOpen ?? '';
		onPrOpen = current.transitionOnPrOpen ?? '';
	});

	// Issue states, because both transitions act on the ISSUE — the one that was
	// opened, or the one a pull request was opened for. Fetched here rather than
	// read off the store so the form works before any item has been opened, and
	// again whenever the repository changes.
	$effect(() => {
		if (!homeLocator || !gitHostingStore.hasItems) return;
		void hostItemsStore.fetchStates('issue').then((options) => {
			states = options;
		});
	});

	const preview = $derived(
		branchTemplate
			.replace(/\{kind\}/g, 'issue')
			.replace(/\{identifier\}/g, '128')
			.replace(/\{slug\}/g, 'sessions-drop-on-reconnect')
	);

	async function save() {
		saving = true;
		try {
			const next: RepoBehaviour = {
				branchTemplate: branchTemplate.trim() || DEFAULT_BRANCH_TEMPLATE,
				transitionOnOpen: onOpen || null,
				transitionOnPrOpen: onPrOpen || null
			};
			await gitHostingStore.setBehaviour(next);
			saved = true;
			setTimeout(() => (saved = false), 1500);
		} finally {
			saving = false;
		}
	}
</script>

<div class="flex flex-col gap-4">
		<label class="flex flex-col gap-1.5">
			<span class="text-xs font-medium text-slate-700 dark:text-slate-300">Branch name</span>
			<input
				type="text"
				class="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100 focus:outline-none focus:border-violet-500"
				value={branchTemplate}
				onchange={(event) => (branchTemplate = event.currentTarget.value)}
				placeholder={DEFAULT_BRANCH_TEMPLATE}
			/>
			<span class="text-xs text-slate-500 dark:text-slate-400">
				<code>{'{kind}'}</code>, <code>{'{identifier}'}</code> and <code>{'{slug}'}</code> are replaced.
				Example: <code class="text-slate-700 dark:text-slate-300">{preview}</code>
			</span>
		</label>

		<label class="flex flex-col gap-1.5">
			<span class="text-xs font-medium text-slate-700 dark:text-slate-300">When an issue is opened in a worktree</span>
			<select
				class="w-full px-3 py-2 text-sm bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100 focus:outline-none focus:border-violet-500"
				value={onOpen}
				onchange={(event) => (onOpen = event.currentTarget.value)}
			>
				<option value="">Do nothing</option>
				{#each states as option (option.value)}
					<option value={option.value}>Move it to “{option.label}”</option>
				{/each}
			</select>
		</label>

		<label class="flex flex-col gap-1.5">
			<span class="text-xs font-medium text-slate-700 dark:text-slate-300">When a pull request is opened for it</span>
			<select
				class="w-full px-3 py-2 text-sm bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100 focus:outline-none focus:border-violet-500"
				value={onPrOpen}
				onchange={(event) => (onPrOpen = event.currentTarget.value)}
			>
				<option value="">Do nothing</option>
				{#each states as option (option.value)}
					<option value={option.value}>Move it to “{option.label}”</option>
				{/each}
			</select>
		</label>

		{#if states.length === 0}
			<p class="text-xs text-slate-500 dark:text-slate-400 m-0">
				This service did not report any states, so transitions are unavailable.
			</p>
		{/if}

		<div class="flex items-center justify-end gap-2">
			{#if saved}<span class="text-xs text-emerald-600 dark:text-emerald-400">Saved</span>{/if}
			<button
				type="button"
				class="flex items-center gap-1.5 h-8 px-3 text-xs font-semibold bg-violet-600 hover:bg-violet-700 border-none rounded-lg text-white cursor-pointer disabled:opacity-50"
				disabled={saving}
				onclick={save}
			>
				{#if saving}
					<Icon name="lucide:loader-circle" class="w-3.5 h-3.5 animate-spin" />
				{/if}
				Save
			</button>
		</div>
</div>
