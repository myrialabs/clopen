<!--
	Wi-Fi info — the current wireless link as this machine's OS reports it.

	Some fields stay null when the OS redacts them (SSID without location
	permission) or only exposes a percentage (RSSI on Linux/Windows).
-->
<script lang="ts">
	import { onMount } from 'svelte';
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import { networkWifiStore as store } from '$frontend/stores/features/network-wifi.svelte';

	const report = $derived(store.report);

	onMount(() => {
		void store.ensureStarted();
	});

	function fmt(value: string | number | null, unit = ''): string {
		return value === null || value === '' ? '—' : `${value}${unit}`;
	}
</script>

<div
	class="flex items-center justify-between gap-2 px-3 py-2 shrink-0 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900"
>
	<div class="flex items-center gap-2 min-w-0 text-[11px] text-slate-500 dark:text-slate-400">
		<Icon name="lucide:wifi" class="w-3.5 h-3.5 shrink-0 text-violet-500" />
		<span class="text-xs font-semibold text-slate-800 dark:text-slate-200 shrink-0">Wi-Fi link</span>
		{#if report}
			<span class="truncate">
				{report.iface ? `${report.iface} · ` : ''}{report.connected ? 'connected' : 'not connected'} · {report.ms} ms
			</span>
		{:else}
			<span class="truncate">Current wireless link</span>
		{/if}
	</div>
	<button
		type="button"
		class="flex items-center justify-center w-7 h-7 shrink-0 rounded-md bg-transparent border-none text-slate-500 dark:text-slate-400 cursor-pointer transition-all duration-150 hover:bg-violet-500/10 hover:text-violet-600 dark:hover:text-violet-400 disabled:opacity-50 disabled:cursor-default"
		onclick={() => void store.load()}
		disabled={store.running}
		title="Refresh Wi-Fi info"
		aria-label="Refresh Wi-Fi info"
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
				<p class="text-xs text-slate-500 dark:text-slate-400">Reading the Wi-Fi link…</p>
			</div>
		{:else if report}
			<section
				class="flex flex-col gap-2 p-3 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800"
			>
				<div class="flex items-center gap-2">
					<Icon
						name={report.connected ? 'lucide:wifi' : 'lucide:wifi-off'}
						class="w-4 h-4 shrink-0 text-violet-500"
					/>
					<span class="text-xs font-semibold text-slate-800 dark:text-slate-200">
						{report.connected ? (report.ssid ?? 'SSID hidden by OS') : 'Not connected'}
					</span>
				</div>
				{#if report.connected}
					<dl class="grid grid-cols-2 gap-x-4 gap-y-1.5 text-[11px]">
						<div class="flex flex-col min-w-0">
							<dt class="text-slate-500 dark:text-slate-400">Interface</dt>
							<dd class="font-mono text-slate-800 dark:text-slate-200">{fmt(report.iface)}</dd>
						</div>
						<div class="flex flex-col min-w-0">
							<dt class="text-slate-500 dark:text-slate-400">BSSID</dt>
							<dd class="font-mono text-slate-800 dark:text-slate-200 break-all">
								{fmt(report.bssid)}
							</dd>
						</div>
						<div class="flex flex-col min-w-0">
							<dt class="text-slate-500 dark:text-slate-400">Band / channel</dt>
							<dd class="text-slate-800 dark:text-slate-200">
								{report.band ?? '—'}{report.channel !== null ? ` · ch ${report.channel}` : ''}
							</dd>
						</div>
						<div class="flex flex-col min-w-0">
							<dt class="text-slate-500 dark:text-slate-400">Security</dt>
							<dd class="text-slate-800 dark:text-slate-200">{fmt(report.security)}</dd>
						</div>
						<div class="flex flex-col min-w-0">
							<dt class="text-slate-500 dark:text-slate-400">Signal</dt>
							<dd class="font-mono text-slate-800 dark:text-slate-200">
								{fmt(report.rssiDbm, ' dBm')}
							</dd>
						</div>
						<div class="flex flex-col min-w-0">
							<dt class="text-slate-500 dark:text-slate-400">Noise</dt>
							<dd class="font-mono text-slate-800 dark:text-slate-200">
								{fmt(report.noiseDbm, ' dBm')}
							</dd>
						</div>
						<div class="flex flex-col min-w-0">
							<dt class="text-slate-500 dark:text-slate-400">PHY rate</dt>
							<dd class="font-mono text-slate-800 dark:text-slate-200">
								{fmt(report.phyRateMbps, ' Mbps')}
							</dd>
						</div>
						<div class="flex flex-col min-w-0">
							<dt class="text-slate-500 dark:text-slate-400">Frequency</dt>
							<dd class="font-mono text-slate-800 dark:text-slate-200">
								{fmt(report.frequencyMhz, ' MHz')}
							</dd>
						</div>
					</dl>
				{/if}
			</section>
			<p class="px-1 text-[11px] text-slate-400 dark:text-slate-500">
				SSID and BSSID can be redacted without location permission. Linux and Windows report
				signal as a percentage, so dBm stays blank there.
			</p>
		{/if}
	</div>
</div>
