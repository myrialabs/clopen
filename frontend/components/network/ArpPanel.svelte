<!--
	ARP / neighbour table — addresses this machine has resolved to a MAC.

	ARP never crosses a router, so the list is the local segment's view: useful
	for spotting a device by manufacturer prefix and for matching an IP that
	answered during a LAN scan. Loaded on open, refreshed on demand.
-->
<script lang="ts">
	import { onMount } from 'svelte';
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import { networkArpStore as store } from '$frontend/stores/features/network-arp.svelte';
	import { DEVICE_META } from './device-meta';

	const report = $derived(store.report);
	const entries = $derived(report?.entries ?? []);
	const localCount = $derived(entries.filter((entry) => entry.local).length);

	/** One column template for the header and every row, so nothing drifts. */
	const COLS =
		'grid-cols-[7.5rem_3rem_7.5rem_5rem_minmax(0,1fr)_4.5rem]';

	onMount(() => {
		void store.ensureStarted();
	});
</script>

<div
	class="flex items-center justify-between gap-2 px-3 py-2 shrink-0 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900"
>
	<div class="flex items-center gap-2 min-w-0 text-[11px] text-slate-500 dark:text-slate-400">
		<Icon name="lucide:table-2" class="w-3.5 h-3.5 shrink-0 text-violet-500" />
		<span class="text-xs font-semibold text-slate-800 dark:text-slate-200 shrink-0">Neighbours</span>
		{#if report}
			<span class="truncate">
				{report.entries.length} entries · {localCount} on this segment · {report.ms} ms
			</span>
		{:else}
			<span class="truncate">Resolved link-layer addresses</span>
		{/if}
	</div>
	<button
		type="button"
		class="flex items-center justify-center w-7 h-7 shrink-0 rounded-md bg-transparent border-none text-slate-500 dark:text-slate-400 cursor-pointer transition-all duration-150 hover:bg-violet-500/10 hover:text-violet-600 dark:hover:text-violet-400 disabled:opacity-50 disabled:cursor-default"
		onclick={() => void store.load()}
		disabled={store.isRunning}
		title="Refresh neighbour table"
		aria-label="Refresh neighbour table"
	>
		<Icon
			name={store.isRunning ? 'lucide:loader-circle' : 'lucide:refresh-cw'}
			class="w-3.5 h-3.5 {store.isRunning ? 'animate-spin' : ''}"
		/>
	</button>
</div>

<div class="flex-1 min-h-0 overflow-y-auto bg-slate-50 dark:bg-slate-950">
	<div class="flex flex-col gap-3 p-3">
		{#if store.error}
			<div
				class="flex items-start gap-2 px-3 py-2 rounded-lg bg-rose-500/10 border border-rose-500/20 text-xs text-rose-700 dark:text-rose-300"
			>
				<Icon name="lucide:triangle-alert" class="w-3.5 h-3.5 shrink-0 mt-0.5" />
				<span class="min-w-0 break-words">{store.error}</span>
			</div>
		{/if}

		{#if !report && store.isRunning}
			<div class="flex flex-col items-center gap-2 py-14 text-center">
				<Icon name="lucide:loader-circle" class="w-7 h-7 animate-spin text-violet-500" />
				<p class="text-xs text-slate-500 dark:text-slate-400">Reading the neighbour table…</p>
			</div>
		{:else if !report}
			<div class="flex flex-col items-center gap-2 py-14 text-center">
				<Icon name="lucide:table-2" class="w-8 h-8 text-slate-300 dark:text-slate-700" />
				<p class="text-xs text-slate-500 dark:text-slate-400 max-w-xs">
					Neighbours this machine has resolved to a MAC.
				</p>
			</div>
		{:else}
			<section
				class="flex flex-col gap-2 p-3 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800"
			>
				<div class="flex items-center gap-2">
					<Icon name="lucide:table-2" class="w-4 h-4 shrink-0 text-violet-500" />
					<span class="text-xs font-semibold text-slate-800 dark:text-slate-200">
						Learned neighbours ({entries.length})
					</span>
				</div>
				{#if entries.length}
					<div
						class="grid {COLS} items-center gap-x-2 px-0.5 text-[10px] uppercase tracking-wide text-slate-400 dark:text-slate-500"
					>
						<span>Address</span>
						<span>Scope</span>
						<span>MAC</span>
						<span>Vendor</span>
						<span>Host</span>
						<span>Device</span>
					</div>
					<ul class="flex flex-col divide-y divide-slate-100 dark:divide-slate-800">
						{#each entries as entry (entry.ip)}
							{@const meta = DEVICE_META[entry.deviceType]}
							<li class="grid {COLS} items-center gap-x-2 py-1.5 min-w-0">
								<span
									class="font-mono text-xs text-slate-800 dark:text-slate-200 truncate"
									title={entry.ip}
								>
									{entry.ip}
								</span>
								<span
									class="text-[10px]
										{entry.local
										? 'text-emerald-600 dark:text-emerald-400'
										: 'text-slate-400 dark:text-slate-500'}"
									title={entry.local
										? 'On a segment this machine is attached to'
										: 'Outside the attached segments'}
								>
									{entry.local ? 'local' : 'routed'}
								</span>
								<span
									class="font-mono text-[11px] text-slate-600 dark:text-slate-400 truncate"
									title={entry.mac}
								>
									{entry.mac}
								</span>
								<span
									class="text-[11px] text-slate-500 dark:text-slate-400 truncate"
									title={entry.vendor ?? 'No vendor for this prefix'}
								>
									{entry.vendor ?? '—'}
								</span>
								<span
									class="text-[11px] text-slate-700 dark:text-slate-300 truncate"
									title={entry.hostname ?? 'No reverse name'}
								>
									{entry.hostname ?? '—'}
								</span>
								{#if entry.deviceType === 'unknown'}
									<span class="text-[11px] text-slate-400 dark:text-slate-500">—</span>
								{:else}
									<span
										class="inline-flex items-center gap-1 justify-self-start px-1.5 py-0.5 rounded-md bg-sky-500/10 text-[10px] text-sky-700 dark:text-sky-300 max-w-full"
										title="Likely {meta.label}: guessed from hostname and vendor prefix, not probed"
									>
										<Icon name={meta.icon} class="w-3 h-3 shrink-0" />
										<span class="truncate">{meta.label}</span>
									</span>
								{/if}
							</li>
						{/each}
					</ul>
				{:else}
					<p class="text-[11px] text-slate-500 dark:text-slate-400">
						No neighbours learned yet: ping an address on the LAN, then refresh.
					</p>
				{/if}
			</section>
			<p class="px-1 text-[11px] text-slate-400 dark:text-slate-500">
				ARP answers only on this segment; behind a router the MAC belongs to the router hop.
				Device types are guessed from hostname and vendor prefix, so randomised MACs can be wrong.
			</p>
		{/if}
	</div>
</div>
