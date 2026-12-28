<!--
	LAN IP check — which addresses are taken, and which are free?

	Opens onto local networks and small private routes listed by the OS. A
	manual address, range or CIDR stays available when the route table has no
	entry for a remote building.

	Answers are split by what they prove: addresses that answered (with the
	evidence and MAC that answered), addresses nothing could be said about, and
	addresses ruled out. The last two stay collapsed, because a /24 is mostly
	empty and the one address the user cares about is the one that answered.
-->
<script lang="ts">
	import { onMount } from 'svelte';
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import NetworkBar from './NetworkBar.svelte';
	import { networkIpStore as store } from '$frontend/stores/features/network-ip.svelte';

	const report = $derived(store.report);
	const inUse = $derived(report?.entries.filter((entry) => entry.usage === 'in-use') ?? []);
	const unknown = $derived(report?.entries.filter((entry) => entry.usage === 'unknown') ?? []);
	const free = $derived(report?.entries.filter((entry) => entry.usage === 'free') ?? []);
	const percent = $derived(
		store.progress && store.progress.total > 0
			? Math.round((store.progress.done / store.progress.total) * 100)
			: 0
	);
	let remoteScanOpen = $state(false);

	/** One column template for the header and every row, so nothing drifts. */
	const COLS =
		'grid-cols-[7.5rem_7.5rem_5rem_minmax(0,1fr)_6.5rem_2.75rem]';

	onMount(() => {
		void store.ensureStarted();
	});

	function toggleRemoteScan(): void {
		if (!remoteScanOpen) store.spec = '';
		remoteScanOpen = !remoteScanOpen;
	}
</script>

<div
	class="flex items-center justify-between gap-2 px-3 py-2 shrink-0 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900"
>
	<div class="flex items-center gap-2 min-w-0 text-[11px] text-slate-500 dark:text-slate-400">
		<Icon name="lucide:ethernet-port" class="w-3.5 h-3.5 shrink-0 text-violet-500" />
		<span class="text-xs font-semibold text-slate-800 dark:text-slate-200 shrink-0">IP in use</span>
		{#if store.isBusy}
			<span class="truncate">
				{#if store.progress}
					{store.progress.done}/{store.progress.total} checked · {store.progress.found} in use
				{:else}
					Detecting local subnet…
				{/if}
			</span>
		{:else if report}
			<span class="truncate" title={report.spec}>
				{report.inUse.length} in use · {report.free.length} free{#if report.unknown.length} · {report.unknown.length} unknown{/if} · {report.scanned} checked · {report.ms} ms
			</span>
		{:else}
			<span class="truncate">Addresses taken and free on a LAN</span>
		{/if}
	</div>
	<button
		type="button"
		class="flex items-center gap-1.5 h-7 px-2 shrink-0 rounded-md bg-transparent border-none text-xs font-medium text-violet-600 dark:text-violet-400 cursor-pointer transition-colors hover:bg-violet-500/10 disabled:opacity-50 disabled:cursor-default"
		onclick={toggleRemoteScan}
		disabled={store.isBusy}
		aria-expanded={remoteScanOpen}
	>
		<Icon name={remoteScanOpen ? 'lucide:x' : 'lucide:route'} class="w-3.5 h-3.5" />
		{remoteScanOpen ? 'Close remote scan' : 'Scan remote subnet'}
	</button>
</div>

{#if remoteScanOpen}
	<NetworkBar
		bind:value={store.spec}
		placeholder="CIDR or range, e.g. 10.20.30.0/24"
		actionLabel="Scan"
		isRunning={store.isBusy}
		onSubmit={() => void store.run()}
	/>
	<p class="px-3 py-2 text-[11px] text-slate-500 dark:text-slate-400 bg-white dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800">
		CIDR or range, up to 256 addresses. Unknown results usually mean a missing route or a firewall filtering probes.
	</p>
{/if}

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

		{#if store.segments.length || store.isBusy}
			<div class="flex flex-wrap items-center gap-1.5 px-1">
				<span class="text-[11px] text-slate-500 dark:text-slate-400 shrink-0">Networks</span>
				{#each store.segments as segment (segment.cidr)}
					{@const active = report?.spec === segment.cidr}
					<button
						type="button"
						class="flex items-center gap-1.5 px-1.5 h-6 rounded-md font-mono text-[11px] cursor-pointer transition-all duration-150 disabled:opacity-50 disabled:cursor-default
							{active
							? 'bg-violet-500/10 text-violet-600 dark:text-violet-400'
							: 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400 hover:bg-violet-500/10 hover:text-violet-600 dark:hover:text-violet-400'}"
						onclick={() => store.scan(segment.cidr)}
						disabled={store.isBusy}
						title={segment.source === 'route'
							? `Routed subnet ${segment.cidr}${segment.nextHop ? ` via ${segment.nextHop}` : ''}`
							: `${segment.name} · ${segment.address} · ${segment.netmask}`}
					>
						<Icon
							name={segment.source === 'route' ? 'lucide:route' : 'lucide:ethernet-port'}
							class="w-3 h-3 shrink-0"
						/>
						{#if segment.source === 'route'}
							<span class="font-sans text-[9px] uppercase tracking-wide text-slate-400">route</span>
						{/if}
						{segment.cidr}
					</button>
				{/each}
				<button
					type="button"
					class="flex items-center justify-center w-6 h-6 shrink-0 rounded-md bg-transparent border-none text-slate-500 dark:text-slate-400 cursor-pointer transition-all duration-150 hover:bg-violet-500/10 hover:text-violet-600 dark:hover:text-violet-400 disabled:opacity-50 disabled:cursor-default"
					onclick={() => void store.refresh()}
					disabled={store.isBusy}
					title="Detect LAN again"
					aria-label="Detect LAN again"
				>
					<Icon
						name={store.isBusy ? 'lucide:loader-circle' : 'lucide:refresh-cw'}
						class="w-3.5 h-3.5 {store.isBusy ? 'animate-spin' : ''}"
					/>
				</button>
			</div>
		{/if}

		{#if store.isBusy}
			<div
				class="flex flex-col gap-2 p-3 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800"
			>
				<div class="flex items-center gap-2 text-xs text-slate-600 dark:text-slate-300">
					<Icon name="lucide:loader-circle" class="w-4 h-4 animate-spin text-violet-500" />
					{#if store.progress}
						Checking {store.progress.done}/{store.progress.total} · {store.progress.found} in use
					{:else}
						Detecting and starting the check…
					{/if}
				</div>
				<div class="h-1.5 w-full rounded-full bg-slate-100 dark:bg-slate-800 overflow-hidden">
					<div
						class="h-full rounded-full bg-violet-500 transition-all duration-200"
						style="width: {percent}%"
					></div>
				</div>
			</div>
		{:else if !report}
			<div class="flex flex-col items-center gap-2 py-14 text-center">
				<Icon name="lucide:ethernet-port" class="w-8 h-8 text-slate-300 dark:text-slate-700" />
				<p class="text-xs text-slate-500 dark:text-slate-400 max-w-xs">
					Find which addresses on this LAN are already taken.
				</p>
				<p class="text-[11px] text-slate-400 dark:text-slate-500 max-w-xs">
					Same segment answers from the neighbour table, so silence means free. Behind a router
					only a reply counts, and silence stays unknown.
				</p>
			</div>
		{:else}
			{#if unknown.length}
				<div
					role="status"
					class="flex items-start gap-2 px-3 py-2 rounded-lg bg-amber-500/10 text-xs text-amber-700 dark:text-amber-300"
				>
					<Icon name="lucide:info" class="w-3.5 h-3.5 shrink-0 mt-0.5" />
					<span class="min-w-0 break-words">
						No probe confirmed {unknown.length} address{unknown.length === 1 ? '' : 'es'}. Check the CIDR and the route; a firewall may filter probes.
					</span>
				</div>
			{/if}

			<section
				class="flex flex-col gap-2 p-3 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800"
			>
				<div class="flex items-center gap-2">
					<Icon name="lucide:plug" class="w-4 h-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
					<span class="text-xs font-semibold text-slate-800 dark:text-slate-200">
						In use ({inUse.length})
					</span>
				</div>
				{#if inUse.length}
					<div
						class="grid {COLS} items-center gap-x-2 px-0.5 text-[10px] uppercase tracking-wide text-slate-400 dark:text-slate-500"
					>
						<span>Address</span>
						<span>MAC</span>
						<span>Vendor</span>
						<span>Host</span>
						<span>Evidence</span>
						<span class="text-right">ms</span>
					</div>
					<ul class="flex flex-col divide-y divide-slate-100 dark:divide-slate-800">
						{#each inUse as entry (entry.ip)}
							<li class="grid {COLS} items-center gap-x-2 py-1.5 min-w-0">
								<span
									class="font-mono text-xs text-slate-800 dark:text-slate-200 truncate"
									title={entry.ip}
								>
									{entry.ip}
								</span>
								<span
									class="font-mono text-[11px] text-slate-600 dark:text-slate-400 truncate"
									title={entry.mac ? 'MAC from the neighbour table' : 'No MAC: nothing on this segment answered ARP'}
								>
									{entry.mac ?? '—'}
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
								<span
									class="font-mono text-[10px] text-emerald-600 dark:text-emerald-400 truncate"
									title="What answered: {entry.evidence.join(', ')}"
								>
									{entry.evidence.join(' · ')}
								</span>
								<span class="font-mono text-[11px] text-slate-500 dark:text-slate-400 text-right">
									{entry.ms ?? '—'}
								</span>
							</li>
						{/each}
					</ul>
				{:else}
					<p class="text-[11px] text-slate-500 dark:text-slate-400">
						Nothing answered on those addresses.
					</p>
				{/if}
			</section>

			{#if unknown.length}
				<details
					class="flex flex-col gap-2 p-3 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800"
				>
					<summary
						class="flex items-center gap-2 cursor-pointer text-xs font-semibold text-slate-800 dark:text-slate-200"
					>
						<Icon name="lucide:circle-question-mark" class="w-4 h-4 shrink-0 text-amber-500" />
						Unknown ({unknown.length})
					</summary>
					<p class="pt-2 text-[11px] text-slate-500 dark:text-slate-400">
						No reply can mean unused, offline or filtering probes. Confirm from the gateway or
						switch MAC table.
					</p>
					<p
						class="pt-1 font-mono text-[11px] leading-relaxed text-amber-700 dark:text-amber-300 break-words"
						title="No reply to ICMP, ARP or TCP"
					>
						{unknown.map((entry) => entry.ip).join(', ')}
					</p>
				</details>
			{/if}

			{#if free.length}
				<details
					class="flex flex-col gap-2 p-3 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800"
				>
					<summary
						class="flex items-center gap-2 cursor-pointer text-xs font-semibold text-slate-800 dark:text-slate-200"
					>
						<Icon name="lucide:circle-off" class="w-4 h-4 shrink-0 text-slate-500" />
						Free ({free.length})
					</summary>
					<p
						class="pt-2 font-mono text-[11px] leading-relaxed text-slate-500 dark:text-slate-400 break-words"
					>
						{free.map((entry) => entry.ip).join(', ')}
					</p>
				</details>
			{/if}
		{/if}
	</div>
</div>
