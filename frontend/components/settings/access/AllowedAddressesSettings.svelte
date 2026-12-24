<script lang="ts">
	/** Only let Clopen open from listed IP addresses. Every change is saved at once; the server refuses one that locks this device out. */
	import { onMount } from 'svelte';
	import ws from '$frontend/utils/ws';
	import { debug } from '$shared/utils/logger';
	import Icon from '../../common/display/Icon.svelte';
	import Dialog from '$frontend/components/common/overlay/Dialog.svelte';
	import Modal from '$frontend/components/common/overlay/Modal.svelte';
	import AccessRow from './AccessRow.svelte';

	interface Entry {
		range: string;
		label: string;
	}

	let loaded = $state(false);
	let enabled = $state(false);
	let open = $state(false);
	let confirming = $state(false);
	let adding = $state(false);
	let entries = $state<Entry[]>([]);
	let yourAddress = $state<string | null>(null);
	let suggested = $state<string | null>(null);
	let local = $state(false);
	let range = $state('');
	let label = $state('');
	let error = $state('');
	let busy = $state(false);

	const canAddMine = $derived(!local && !!suggested && !entries.some((entry) => entry.range === suggested));

	async function load() {
		try {
			const result = await ws.http('auth:get-ip-allowlist', {});
			enabled = result.enabled;
			entries = result.entries;
			yourAddress = result.yourAddress;
			suggested = result.suggestedRange;
			local = result.local;
			loaded = true;
		} catch (err) {
			debug.error('settings', 'Could not load the allowed addresses:', err);
		}
	}

	async function save(next: { enabled?: boolean; entries?: Entry[] }): Promise<boolean> {
		busy = true;
		error = '';
		try {
			const saved = await ws.http('auth:set-ip-allowlist', {
				enabled: next.enabled ?? enabled,
				entries: $state.snapshot(next.entries ?? entries)
			});
			enabled = saved.enabled;
			entries = saved.entries;
			return true;
		} catch (err) {
			error = err instanceof Error ? err.message : 'The addresses could not be saved';
			return false;
		} finally {
			busy = false;
		}
	}

	/** The form for a new address, filled in with this device's own while that is not listed. */
	function startAdding() {
		range = canAddMine ? suggested! : '';
		label = canAddMine ? 'My address' : '';
		error = '';
		adding = true;
	}

	async function show() {
		error = '';
		adding = false;
		open = true;
		// This device may have changed address since the page was opened.
		await load();
		if (entries.length === 0) startAdding();
	}

	/** On with addresses listed: ask first, as every other device is cut off. With none: list some. */
	function toggle() {
		if (enabled) void turnOff();
		else if (entries.length > 0) confirming = true;
		else void show();
	}

	async function turnOn() {
		confirming = false;
		if (await save({ enabled: true })) open = false;
		// Why it was refused — usually this device is not listed — is fixed in the list.
		else open = true;
	}

	async function turnOff() {
		if (!(await save({ enabled: false }))) open = true;
	}

	async function remove(entry: Entry) {
		if (enabled && entries.length === 1) {
			error = 'Turn this off before removing the last address';
			return;
		}
		if (await save({ entries: entries.filter((other) => other.range !== entry.range) }) && entries.length === 0) startAdding();
	}

	async function add() {
		if (!range.trim() || busy) return;
		if (await save({ entries: [...entries, { range, label }] })) {
			adding = false;
		}
	}

	onMount(load);

	const inputClass = 'w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 text-sm focus:outline-none focus:ring-2 focus:ring-violet-500';
	const secondaryButton = 'inline-flex items-center justify-center gap-1.5 shrink-0 py-2 px-3.5 bg-violet-500/10 border border-violet-500/20 dark:border-violet-500/25 rounded-lg text-violet-600 dark:text-violet-400 text-sm font-semibold transition-colors hover:bg-violet-500/20 disabled:opacity-50 disabled:cursor-not-allowed';
</script>

<AccessRow
	title="Allowed addresses"
	hint={enabled ? `Only opens from ${entries.length === 1 ? '1 address' : `${entries.length} addresses`}` : 'Only open from IP addresses you choose'}
	action="Manage"
	onopen={loaded ? () => void show() : undefined}
	checked={loaded ? enabled : undefined}
	{busy}
	ontoggle={toggle}
/>

<Modal isOpen={open} onClose={() => (open = false)} title="Allowed addresses" size="sm" mobileFullscreen>
	<div class="space-y-4">
		{#if entries.length > 0}
			<div class="border border-slate-200 dark:border-slate-700 rounded-xl divide-y divide-slate-200 dark:divide-slate-700 max-h-72 overflow-y-auto">
				{#each entries as entry (entry.range)}
					<div class="flex items-center gap-3 py-3 pl-4 pr-3">
						<div class="flex-1 min-w-0">
							<div class="font-mono text-sm text-slate-900 dark:text-slate-100 break-all">{entry.range}</div>
							{#if entry.label}
								<div class="text-xs text-slate-500 dark:text-slate-400">{entry.label}</div>
							{/if}
						</div>
						<button type="button" disabled={busy} onclick={() => remove(entry)} title="Remove address" aria-label="Remove address"
							class="flex items-center justify-center w-8 h-8 shrink-0 rounded-lg text-slate-500 hover:text-red-600 hover:bg-red-500/10 transition-colors">
							<Icon name="lucide:trash-2" class="w-4 h-4" />
						</button>
					</div>
				{/each}
			</div>
		{/if}

		{#if adding}
			<form class="space-y-3" onsubmit={(e) => { e.preventDefault(); void add(); }}>
				<h3 class="text-sm font-semibold text-slate-900 dark:text-slate-100">New address</h3>
				<input type="text" aria-label="IP address or range" bind:value={range} placeholder="203.0.113.7 or 203.0.113.0/24" spellcheck="false" autocapitalize="off" class="{inputClass} font-mono" />
				<input type="text" aria-label="Name for this address" bind:value={label} placeholder="Name, like Office (optional)" maxlength={80} class={inputClass} />
				<div class="flex justify-end gap-2">
					{#if entries.length > 0}
						<button type="button" onclick={() => { adding = false; error = ''; }} class="py-2 px-3.5 rounded-lg text-slate-600 dark:text-slate-400 text-sm font-semibold hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors">Cancel</button>
					{/if}
					<button type="submit" disabled={busy || !range.trim()}
						class="py-2 px-4 rounded-lg bg-violet-600 hover:bg-violet-700 text-white text-sm font-semibold transition-colors disabled:opacity-50 disabled:cursor-not-allowed">Add</button>
				</div>
			</form>
		{:else if entries.length > 0}
			<button type="button" onclick={startAdding} class="w-full {secondaryButton}">
				<Icon name="lucide:plus" class="w-4 h-4" />
				Add address
			</button>
		{/if}

		{#if error}
			<p class="text-sm text-red-500">{error}</p>
		{/if}

		{#if local || yourAddress}
			<p class="flex items-start gap-2 text-xs text-slate-500 dark:text-slate-400">
				<Icon name="lucide:info" class="w-3.5 h-3.5 mt-0.5 shrink-0" />
				{#if local}
					<span>You are on the computer Clopen runs on, which is never blocked.</span>
				{:else}
					<span>Your address now: <span class="font-mono break-all">{yourAddress}</span></span>
				{/if}
			</p>
		{/if}

		{#if !enabled && !adding && entries.length > 0}
			<button type="button" onclick={() => (confirming = true)} disabled={busy}
				class="w-full py-2.5 px-4 rounded-lg bg-violet-600 hover:bg-violet-700 text-white text-sm font-semibold transition-colors disabled:opacity-50">
				Turn on
			</button>
		{/if}
	</div>
</Modal>

<Dialog
	bind:isOpen={confirming}
	onClose={() => (confirming = false)}
	type="warning"
	title="Only allow these addresses?"
	message={`Every device outside ${entries.length === 1 ? 'the address' : `the ${entries.length} addresses`} you listed is cut off right away. If your own address changes, run "clopen recover" on the server to get back in.`}
	confirmText="Turn on"
	onConfirm={turnOn}
/>
