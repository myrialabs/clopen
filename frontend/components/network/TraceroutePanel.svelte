<!--
	Traceroute — the router path packets take to a typed host.
-->
<script lang="ts">
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import NetworkBar from './NetworkBar.svelte';
	import { networkTracerouteStore as store } from '$frontend/stores/features/network-traceroute.svelte';

	const report = $derived(store.report);
</script>

<NetworkBar
	bind:value={store.target}
	placeholder="example.com or 1.1.1.1"
	actionLabel="Trace"
	isRunning={store.running}
	onSubmit={() => void store.run()}
/>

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

		{#if !report && !store.running}
			<div class="flex flex-col items-center gap-2 py-14 text-center">
				<Icon name="lucide:route" class="w-8 h-8 text-slate-300 dark:text-slate-700" />
				<p class="text-xs text-slate-500 dark:text-slate-400 max-w-xs">
					Trace the router hops between this machine and a host.
				</p>
				<p class="text-[11px] text-slate-400 dark:text-slate-500 max-w-xs">
					Up to 20 hops per run. Silent hops stay in the list as timeouts.
				</p>
			</div>
		{:else if store.running}
			<div class="flex flex-col items-center gap-2 py-14 text-center">
				<Icon name="lucide:loader-circle" class="w-7 h-7 animate-spin text-violet-500" />
				<p class="text-xs text-slate-500 dark:text-slate-400">
					Tracing route to <span class="font-mono">{store.target.trim()}</span>…
				</p>
			</div>
		{:else if report}
			<section
				class="flex flex-col gap-2 p-3 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800"
			>
				<div class="flex items-center gap-2 text-[11px] text-slate-500 dark:text-slate-400">
					<Icon name="lucide:route" class="w-4 h-4 shrink-0 text-violet-500" />
					<span class="font-mono truncate text-slate-700 dark:text-slate-300">{report.host}</span>
					<span class="ml-auto shrink-0">{report.hops.length} hops · {report.ms} ms</span>
				</div>
				{#if report.hops.length}
					<ol class="flex flex-col divide-y divide-slate-100 dark:divide-slate-800">
						{#each report.hops as hop (hop.hop)}
							<li
								class="grid grid-cols-[1.5rem_minmax(0,11rem)_minmax(0,1fr)_4.5rem] items-center gap-x-2 py-1.5 min-w-0"
							>
								<span class="font-mono text-[11px] text-slate-400">{hop.hop}</span>
								{#if hop.timedOut}
									<span class="text-xs text-amber-600 dark:text-amber-400">* timeout</span>
									<span></span>
								{:else}
									<span
										class="font-mono text-xs text-slate-800 dark:text-slate-200 truncate"
										title={hop.ip ?? hop.host ?? 'unknown'}
									>
										{hop.ip ?? hop.host ?? 'unknown'}
									</span>
									<span
										class="text-[11px] text-slate-500 dark:text-slate-400 truncate"
										title={hop.host && hop.ip && hop.host !== hop.ip ? hop.host : ''}
									>
										{hop.host && hop.ip && hop.host !== hop.ip ? hop.host : ''}
									</span>
								{/if}
								<span class="font-mono text-[11px] text-slate-500 dark:text-slate-400 text-right">
									{hop.rttMs !== null ? `${hop.rttMs} ms` : '—'}
								</span>
							</li>
						{/each}
					</ol>
				{:else}
					<p class="text-[11px] text-slate-500 dark:text-slate-400">
						Traceroute produced no hops.
					</p>
				{/if}
			</section>
		{/if}
	</div>
</div>
