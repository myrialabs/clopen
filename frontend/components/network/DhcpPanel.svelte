<!--
	DHCP & resolver — what this machine learned from the local network.

	Shows the lease this machine holds and the resolvers it will ask. The
	router's full lease table lives on the router and is not readable here.
-->
<script lang="ts">
	import { onMount } from 'svelte';
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import { networkDhcpStore as store } from '$frontend/stores/features/network-dhcp.svelte';

	const report = $derived(store.report);

	onMount(() => {
		void store.ensureStarted();
	});

	function leaseTime(seconds: number | null): string {
		if (seconds === null) return '—';
		if (seconds < 60) return `${seconds}s`;
		if (seconds < 3600) return `${Math.round(seconds / 60)}m`;
		if (seconds < 86400) return `${Math.round(seconds / 360) / 10}h`;
		return `${Math.round(seconds / 8640) / 10}d`;
	}
</script>

<div
	class="flex items-center justify-between gap-2 px-3 py-2 shrink-0 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900"
>
	<div class="flex items-center gap-2 min-w-0 text-[11px] text-slate-500 dark:text-slate-400">
		<Icon name="lucide:server" class="w-3.5 h-3.5 shrink-0 text-violet-500" />
		<span class="text-xs font-semibold text-slate-800 dark:text-slate-200 shrink-0">
			DHCP & resolver
		</span>
		{#if report}
			<span class="truncate">
				{report.leases.length} {report.leases.length === 1 ? 'lease' : 'leases'} · {report.ms} ms
			</span>
		{:else}
			<span class="truncate">Lease and DNS configuration</span>
		{/if}
	</div>
	<button
		type="button"
		class="flex items-center justify-center w-7 h-7 shrink-0 rounded-md bg-transparent border-none text-slate-500 dark:text-slate-400 cursor-pointer transition-all duration-150 hover:bg-violet-500/10 hover:text-violet-600 dark:hover:text-violet-400 disabled:opacity-50 disabled:cursor-default"
		onclick={() => void store.load()}
		disabled={store.running}
		title="Refresh DHCP and resolver"
		aria-label="Refresh DHCP and resolver"
	>
		<Icon
			name={store.running ? 'lucide:loader-circle' : 'lucide:refresh-cw'}
			class="w-3.5 h-3.5 {store.running ? 'animate-spin' : ''}"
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

		{#if !report && store.running}
			<div class="flex flex-col items-center gap-2 py-14 text-center">
				<Icon name="lucide:loader-circle" class="w-7 h-7 animate-spin text-violet-500" />
				<p class="text-xs text-slate-500 dark:text-slate-400">Reading lease and resolvers…</p>
			</div>
		{:else if report}
			{#if report.apipa}
				<div
					class="flex items-start gap-2 px-3 py-2 rounded-lg bg-amber-500/10 border border-amber-500/20 text-xs text-amber-700 dark:text-amber-300"
				>
					<Icon name="lucide:triangle-alert" class="w-3.5 h-3.5 shrink-0 mt-0.5" />
					<span class="min-w-0 break-words">
						Self-assigned 169.254.x.x address: DHCP did not answer on this link.
					</span>
				</div>
			{/if}

			<section
				class="flex flex-col gap-2 p-3 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800"
			>
				<div class="flex items-center gap-2">
					<Icon name="lucide:plug-zap" class="w-4 h-4 shrink-0 text-violet-500" />
					<span class="text-xs font-semibold text-slate-800 dark:text-slate-200">
						DHCP leases ({report.leases.length})
					</span>
				</div>
				{#if report.leases.length}
					<div class="flex flex-col gap-2">
						{#each report.leases as lease (lease.iface ?? lease.ipAddress)}
							<div class="flex flex-col gap-1 p-2 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-100 dark:border-slate-800">
								<div class="grid grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-2 text-xs">
									<span
										class="font-mono font-semibold text-slate-800 dark:text-slate-200 truncate"
										title={lease.ipAddress ?? 'No address in this lease'}
									>
										{lease.ipAddress ?? '—'}
									</span>
									{#if lease.iface}
										<span class="px-1.5 py-0.5 rounded-md bg-slate-100 dark:bg-slate-800 font-mono text-[10px] text-slate-500 dark:text-slate-400">
											{lease.iface}
										</span>
									{:else}
										<span></span>
									{/if}
									{#if lease.leaseType}
										<span class="px-1.5 py-0.5 rounded-md bg-emerald-500/10 text-[10px] text-emerald-700 dark:text-emerald-300">
											{lease.leaseType}
										</span>
									{:else}
										<span></span>
									{/if}
								</div>
								<dl class="grid grid-cols-2 gap-x-4 gap-y-1 text-[11px]">
									<div class="grid grid-cols-[3.75rem_minmax(0,1fr)] items-baseline gap-1 min-w-0">
										<dt class="text-slate-500 dark:text-slate-400">Mask</dt>
										<dd class="font-mono text-slate-700 dark:text-slate-300 truncate">{lease.subnetMask ?? '—'}</dd>
									</div>
									<div class="grid grid-cols-[3.75rem_minmax(0,1fr)] items-baseline gap-1 min-w-0">
										<dt class="text-slate-500 dark:text-slate-400">Router</dt>
										<dd class="font-mono text-slate-700 dark:text-slate-300 truncate">{lease.router ?? '—'}</dd>
									</div>
									<div class="grid grid-cols-[3.75rem_minmax(0,1fr)] items-baseline gap-1 min-w-0">
										<dt class="text-slate-500 dark:text-slate-400">Server</dt>
										<dd class="font-mono text-slate-700 dark:text-slate-300 truncate">{lease.serverIdentifier ?? '—'}</dd>
									</div>
									<div class="grid grid-cols-[3.75rem_minmax(0,1fr)] items-baseline gap-1 min-w-0">
										<dt class="text-slate-500 dark:text-slate-400">Lease</dt>
										<dd class="font-mono text-slate-700 dark:text-slate-300 truncate">{leaseTime(lease.leaseSeconds)}</dd>
									</div>
								</dl>
								{#if lease.dnsServers.length}
									<div
										class="grid grid-cols-[3.75rem_minmax(0,1fr)] items-baseline gap-1 text-[11px] min-w-0"
									>
										<span class="text-slate-500 dark:text-slate-400">DNS</span>
										<span
											class="font-mono text-slate-700 dark:text-slate-300 truncate"
											title={lease.dnsServers.join(', ')}
										>
											{lease.dnsServers.join(', ')}
										</span>
									</div>
								{/if}
								{#if lease.domainSearch.length}
									<div
										class="grid grid-cols-[3.75rem_minmax(0,1fr)] items-baseline gap-1 text-[11px] min-w-0"
									>
										<span class="text-slate-500 dark:text-slate-400">Search</span>
										<span
											class="font-mono text-slate-700 dark:text-slate-300 truncate"
											title={lease.domainSearch.join(', ')}
										>
											{lease.domainSearch.join(', ')}
										</span>
									</div>
								{/if}
							</div>
						{/each}
					</div>
				{:else}
					<p class="text-[11px] text-slate-500 dark:text-slate-400">
						No DHCP lease packet readable on this system.
					</p>
				{/if}
			</section>

			<section
				class="flex flex-col gap-2 p-3 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800"
			>
				<div class="flex items-center gap-2">
					<Icon name="lucide:list-tree" class="w-4 h-4 shrink-0 text-violet-500" />
					<span class="text-xs font-semibold text-slate-800 dark:text-slate-200">
						Resolver order ({report.resolverOrder.length})
					</span>
				</div>
				{#if report.resolverOrder.length}
					<ol class="flex flex-col divide-y divide-slate-100 dark:divide-slate-800">
						{#each report.resolverOrder as resolver, index (index)}
							<li class="grid grid-cols-[1.25rem_minmax(0,1fr)] items-start gap-x-2 py-1.5 text-[11px] min-w-0">
								<span class="font-mono text-slate-400">#{index + 1}</span>
								<div class="flex flex-col gap-0.5 min-w-0">
									<div class="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 min-w-0">
										<span
											class="font-mono text-slate-800 dark:text-slate-200 truncate"
											title={resolver.nameservers.length
												? resolver.nameservers.join(', ')
												: 'no nameserver'}
										>
											{resolver.nameservers.length ? resolver.nameservers.join(', ') : 'no nameserver'}
										</span>
										{#if resolver.domain}
											<span
												class="px-1.5 py-0.5 rounded-md bg-slate-100 dark:bg-slate-800 text-[10px] text-slate-600 dark:text-slate-300 truncate max-w-[10rem]"
												title="Search domain"
											>
												{resolver.domain}
											</span>
										{/if}
									</div>
									{#if resolver.searchDomains.length}
										<span
											class="text-slate-500 dark:text-slate-400 truncate"
											title="Search domains: {resolver.searchDomains.join(' ')}"
										>
											search {resolver.searchDomains.join(' ')}
										</span>
									{/if}
								</div>
							</li>
						{/each}
					</ol>
				{:else}
					<p class="text-[11px] text-slate-500 dark:text-slate-400">No resolver order available.</p>
				{/if}
			</section>

			<section
				class="flex flex-col gap-2 p-3 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800"
			>
				<div class="flex items-center gap-2">
					<Icon name="lucide:file-key" class="w-4 h-4 shrink-0 text-violet-500" />
					<span class="text-xs font-semibold text-slate-800 dark:text-slate-200">resolv.conf</span>
				</div>
				{#if report.resolvConfDns.length}
					<div class="grid grid-cols-[5.5rem_minmax(0,1fr)] items-baseline gap-x-2 text-[11px] min-w-0">
						<span class="text-slate-500 dark:text-slate-400">Nameservers</span>
						<span
							class="font-mono text-slate-700 dark:text-slate-300 truncate"
							title={report.resolvConfDns.join(', ')}
						>
							{report.resolvConfDns.join(', ')}
						</span>
					</div>
				{:else}
					<p class="text-[11px] text-slate-500 dark:text-slate-400">No nameserver in resolv.conf.</p>
				{/if}
				{#if report.resolvConfSearch.length}
					<div class="grid grid-cols-[5.5rem_minmax(0,1fr)] items-baseline gap-x-2 text-[11px] min-w-0">
						<span class="text-slate-500 dark:text-slate-400">Search</span>
						<span
							class="font-mono text-slate-700 dark:text-slate-300 truncate"
							title={report.resolvConfSearch.join(', ')}
						>
							{report.resolvConfSearch.join(', ')}
						</span>
					</div>
				{/if}
			</section>

			{#if report.notes.length}
				<ul class="flex flex-col gap-1 pl-4 list-disc text-[11px] text-slate-400 dark:text-slate-500">
					{#each report.notes as note (note)}
						<li>{note}</li>
					{/each}
				</ul>
			{/if}
		{/if}
	</div>
</div>
