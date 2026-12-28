<!--
	LAN discovery — sweep this machine's subnet and list what answered.

	Only local segments are offered: a sweep stays inside networks the OS
	already reports. ICMP reply or neighbour-table MAC proves a host; vendor,
	hostname and device type are best-effort enrichment and stay unknown.
-->
<script lang="ts">
	import { onMount } from 'svelte';
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import { networkLanStore as store } from '$frontend/stores/features/network-lan.svelte';
	import { DEVICE_META } from './device-meta';

	const report = $derived(store.report);
	const entries = $derived(report?.entries ?? []);
	const percent = $derived(
		store.progress && store.progress.total > 0
			? Math.round((store.progress.done / store.progress.total) * 100)
			: 0
	);

	/** One column template for the header and every row, so nothing drifts. */
	const COLS =
		'grid-cols-[7.5rem_6.25rem_7.5rem_5rem_minmax(0,1fr)_4.5rem]';

	onMount(() => {
		void store.ensureStarted();
	});
</script>

<div
	class="flex items-center justify-between gap-2 px-3 py-2 shrink-0 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900"
>
	<div class="flex items-center gap-2 min-w-0 text-[11px] text-slate-500 dark:text-slate-400">
		<Icon name="lucide:radar" class="w-3.5 h-3.5 shrink-0 text-violet-500" />
		<span class="text-xs font-semibold text-slate-800 dark:text-slate-200 shrink-0">LAN discovery</span>
		{#if store.isBusy}
			<span class="truncate">
				{#if store.progress}
					{store.progress.done}/{store.progress.total} probed · {store.progress.found} found
				{:else}
					Detecting local subnet…
				{/if}
			</span>
		{:else if report}
			<span class="truncate">
				{entries.length} hosts · {report.scanned} probed · {report.ms} ms
			</span>
		{:else}
			<span class="truncate">Hosts on the attached LAN subnet</span>
		{/if}
	</div>
	<button
		type="button"
		class="flex items-center justify-center w-7 h-7 shrink-0 rounded-md bg-transparent border-none text-slate-500 dark:text-slate-400 cursor-pointer transition-all duration-150 hover:bg-violet-500/10 hover:text-violet-600 dark:hover:text-violet-400 disabled:opacity-50 disabled:cursor-default"
		onclick={() => void store.refresh()}
		disabled={store.isBusy}
		title="Detect and sweep again"
		aria-label="Detect and sweep again"
	>
		<Icon
			name={store.isBusy ? 'lucide:loader-circle' : 'lucide:refresh-cw'}
			class="w-3.5 h-3.5 {store.isBusy ? 'animate-spin' : ''}"
		/>
	</button>
</div>

<div class="flex-1 min-h-0 overflow-y-auto bg-slate-50 dark:bg-slate-950">
	<div class="flex flex-col gap-3 p-3">
		{#if store.segments.length}
			<div class="flex flex-wrap items-center gap-1.5 px-1">
				<span class="text-[11px] text-slate-500 dark:text-slate-400 shrink-0">Networks</span>
				{#each store.segments as segment (segment.cidr)}
					{@const active = report?.subnet === segment.cidr}
					<button
						type="button"
						class="flex items-center gap-1.5 px-1.5 h-6 rounded-md font-mono text-[11px] cursor-pointer transition-all duration-150 disabled:opacity-50 disabled:cursor-default
							{active
							? 'bg-violet-500/10 text-violet-600 dark:text-violet-400'
							: 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400 hover:bg-violet-500/10 hover:text-violet-600 dark:hover:text-violet-400'}"
						onclick={() => void store.run(segment.cidr)}
						disabled={store.isBusy}
						title={segment.source === 'route'
							? `Routed subnet ${segment.cidr}${segment.nextHop ? ` via ${segment.nextHop}` : ''}`
							: `${segment.name} · ${segment.address} · ${segment.netmask}`}
					>
						<Icon
							name={segment.source === 'route' ? 'lucide:route' : 'lucide:ethernet-port'}
							class="w-3 h-3 shrink-0"
						/>
						{segment.cidr}
					</button>
				{/each}
			</div>
		{/if}

		{#if store.error}
			<div
				class="flex items-start gap-2 px-3 py-2 rounded-lg bg-rose-500/10 border border-rose-500/20 text-xs text-rose-700 dark:text-rose-300"
			>
				<Icon name="lucide:triangle-alert" class="w-3.5 h-3.5 shrink-0 mt-0.5" />
				<span class="min-w-0 break-words">{store.error}</span>
			</div>
		{/if}

		{#if store.isBusy}
			<div class="flex flex-col gap-2 p-3 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
				<div class="flex items-center gap-2 text-xs text-slate-600 dark:text-slate-300">
					<Icon name="lucide:loader-circle" class="w-4 h-4 animate-spin text-violet-500" />
					{#if store.progress}
						Probing {store.progress.done}/{store.progress.total} · {store.progress.found} found
					{:else}
						Detecting and starting the sweep…
					{/if}
				</div>
				<div class="h-1.5 w-full rounded-full bg-slate-100 dark:bg-slate-800 overflow-hidden">
					<div
						class="h-full rounded-full bg-violet-500 transition-all duration-200"
						style="width: {percent}%"
					></div>
				</div>
			</div>
		{/if}

		{#if report && !store.isBusy}
			<section
				class="flex flex-col gap-2 p-3 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800"
			>
				<div class="flex items-center gap-2">
					<Icon name="lucide:waypoints" class="w-4 h-4 shrink-0 text-violet-500" />
					<span class="text-xs font-semibold text-slate-800 dark:text-slate-200">
						Hosts ({entries.length}) on {report.subnet ?? 'subnet'}
					</span>
				</div>
				{#if entries.length}
					<div
						class="grid {COLS} items-center gap-x-2 px-0.5 text-[10px] uppercase tracking-wide text-slate-400 dark:text-slate-500"
					>
						<span>Address</span>
						<span>Reply</span>
						<span>MAC</span>
						<span>Vendor</span>
						<span>Host</span>
						<span>Device</span>
					</div>
					<ul class="flex flex-col divide-y divide-slate-100 dark:divide-slate-800">
						{#each entries as entry (entry.ip)}
							{@const meta = DEVICE_META[entry.deviceType]}
							{@const up = entry.status === 'up'}
							<li class="grid {COLS} items-center gap-x-2 py-1.5 min-w-0">
								<span
									class="font-mono text-xs text-slate-800 dark:text-slate-200 truncate"
									title={entry.ip}
								>
									{entry.ip}
								</span>
								<span
									class="font-mono text-[10px] truncate
										{up
										? 'text-emerald-600 dark:text-emerald-400'
										: 'text-amber-600 dark:text-amber-400'}"
									title={up ? 'Answered ICMP echo' : 'Only visible in the neighbour table'}
								>
									{up ? 'up' : 'arp-only'}{entry.latencyMs !== null ? ` · ${entry.latencyMs} ms` : ''}
								</span>
								<span
									class="font-mono text-[11px] text-slate-600 dark:text-slate-400 truncate"
									title={entry.mac ?? 'No MAC in the neighbour table'}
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
						No host answered on {report.subnet ?? 'this subnet'}. Devices that drop ICMP stay
						hidden until this machine talks to them.
					</p>
				{/if}
			</section>
			<p class="px-1 text-[11px] text-slate-400 dark:text-slate-500">
				Only attached subnets are swept. Device types are guessed from hostname and vendor
				prefix, so randomised MACs can be wrong.
			</p>
		{/if}
	</div>
</div>
