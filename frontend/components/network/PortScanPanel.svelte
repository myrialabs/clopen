<!--
	Port scan — connect-scan a bounded list of ports on one host.

	Open ports are the answer, so they lead; closed ports stay one click away so
	the scan still shows what was tested and why a port looked closed.
-->
<script lang="ts">
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import { networkPortScanStore as store } from '$frontend/stores/features/network-port-scan.svelte';
	import { PORT_PRESETS } from '$shared/utils/port-services';

	const report = $derived(store.report);
	const open = $derived(report?.entries.filter((entry) => entry.open) ?? []);
	const closed = $derived(report?.entries.filter((entry) => !entry.open) ?? []);
	const activePreset = $derived(PORT_PRESETS.find((preset) => preset.ports === store.ports)?.id ?? null);

	function submit(event: SubmitEvent): void {
		event.preventDefault();
		void store.run();
	}
</script>

<form
	class="flex flex-wrap items-center gap-2 px-3 py-2 shrink-0 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900"
	onsubmit={submit}
>
	<div
		class="flex items-center gap-2 flex-1 min-w-[10rem] px-2.5 h-8 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800"
	>
		<Icon name="lucide:search" class="w-3.5 h-3.5 shrink-0 text-slate-400" />
		<input
			type="text"
			class="flex-1 min-w-0 bg-transparent border-none outline-none text-xs text-slate-800 dark:text-slate-200 placeholder:text-slate-400"
			placeholder="example.com or 192.168.1.10"
			bind:value={store.target}
			autocapitalize="off"
			autocomplete="off"
			spellcheck={false}
		/>
	</div>
	<div
		class="flex items-center gap-2 w-40 sm:w-52 px-2.5 h-8 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800"
	>
		<Icon name="lucide:scan-line" class="w-3.5 h-3.5 shrink-0 text-slate-400" />
		<input
			type="text"
			class="flex-1 min-w-0 bg-transparent border-none outline-none font-mono text-xs text-slate-800 dark:text-slate-200 placeholder:text-slate-400"
			placeholder="22,80,443,8000-8010"
			bind:value={store.ports}
			autocapitalize="off"
			autocomplete="off"
			spellcheck={false}
			aria-label="Ports"
		/>
	</div>
	<button
		type="submit"
		class="flex items-center justify-center gap-1.5 h-8 px-3 shrink-0 bg-violet-600 border-none rounded-lg text-xs font-medium text-white cursor-pointer transition-all duration-150 hover:bg-violet-700 disabled:opacity-50 disabled:cursor-default"
		disabled={store.isRunning || !store.target.trim() || !store.ports.trim()}
	>
		<Icon
			name={store.isRunning ? 'lucide:loader-circle' : 'lucide:play'}
			class="w-3.5 h-3.5 {store.isRunning ? 'animate-spin' : ''}"
		/>
		{store.isRunning ? 'Scanning' : 'Scan'}
	</button>
</form>

<div
	class="flex flex-wrap items-center gap-1.5 px-3 py-2 shrink-0 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900"
>
	<span class="text-[11px] text-slate-500 dark:text-slate-400 shrink-0">Presets</span>
	{#each PORT_PRESETS as preset (preset.id)}
		{@const active = activePreset === preset.id}
		<button
			type="button"
			class="flex items-center h-6 px-2 rounded-md border-none text-[11px] font-medium cursor-pointer transition-all duration-150
				{active
				? 'bg-violet-500/10 text-violet-600 dark:text-violet-400'
				: 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400 hover:bg-violet-500/10 hover:text-violet-600 dark:hover:text-violet-400'}"
			title={preset.hint}
			onclick={() => (store.ports = preset.ports)}
		>
			{preset.label}
		</button>
	{/each}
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

		{#if !report}
			<div class="flex flex-col items-center gap-2 py-14 text-center">
				<Icon name="lucide:scan-line" class="w-8 h-8 text-slate-300 dark:text-slate-700" />
				<p class="text-xs text-slate-500 dark:text-slate-400 max-w-xs">
					Check which TCP ports accept a connect. Up to 200 ports per run.
				</p>
				<p class="text-[11px] text-slate-400 dark:text-slate-500 max-w-xs">
					Use commas and ranges, like <code class="font-mono">22,80,443,8000-8010</code>.
				</p>
			</div>
		{:else}
			<div class="flex items-center gap-2 px-1 text-[11px] text-slate-500 dark:text-slate-400">
				<span class="font-mono truncate">{report.host}</span>
				<span class="shrink-0">·</span>
				<span class="shrink-0">{report.scanned} scanned</span>
				<span class="shrink-0">·</span>
				<span class="shrink-0 text-emerald-600 dark:text-emerald-400">
					{report.openPorts.length} open
				</span>
				<span class="shrink-0">·</span>
				<span class="shrink-0">{report.ms} ms</span>
			</div>

			<section
				class="flex flex-col gap-2 p-3 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800"
			>
				<div class="flex items-center gap-2">
					<Icon name="lucide:unplug" class="w-4 h-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
					<span class="text-xs font-semibold text-slate-800 dark:text-slate-200">
						Open ({open.length})
					</span>
				</div>
				{#if open.length}
					<ul class="flex flex-col divide-y divide-slate-100 dark:divide-slate-800">
						{#each open as entry (entry.port)}
							<li
								class="grid grid-cols-[4.5rem_minmax(0,1fr)_4.5rem] items-center gap-x-2 py-1.5 min-w-0"
							>
								<span class="font-mono text-xs text-slate-800 dark:text-slate-200">
									:{entry.port}
								</span>
								<span
									class="font-mono text-[11px] text-violet-600 dark:text-violet-400 truncate"
									title={entry.service ?? 'No service name for this port'}
								>
									{entry.service ?? '—'}
								</span>
								<span class="font-mono text-[11px] text-slate-500 dark:text-slate-400 text-right">
									{entry.ms !== null ? `${entry.ms} ms` : '—'}
								</span>
							</li>
						{/each}
					</ul>
				{:else}
					<p class="text-[11px] text-slate-500 dark:text-slate-400">
						No open ports answered on that host.
					</p>
				{/if}
			</section>

			{#if closed.length}
				<details
					class="flex flex-col gap-2 p-3 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800"
				>
					<summary
						class="flex items-center gap-2 cursor-pointer text-xs font-semibold text-slate-800 dark:text-slate-200"
					>
						<Icon name="lucide:circle-off" class="w-4 h-4 shrink-0 text-slate-500" />
						Closed / filtered ({closed.length})
					</summary>
					<ul class="flex flex-col divide-y divide-slate-100 dark:divide-slate-800 pt-2">
						{#each closed as entry (entry.port)}
							<li
								class="grid grid-cols-[4rem_minmax(0,1fr)_auto] items-center gap-x-2 py-1.5 min-w-0 text-[11px]"
							>
								<span class="font-mono text-slate-700 dark:text-slate-300">:{entry.port}</span>
								<span
									class="font-mono text-[10px] text-slate-500 dark:text-slate-400 truncate"
									title={entry.service ?? 'No service name for this port'}
								>
									{entry.service ?? '—'}
								</span>
								<span
									class="text-slate-500 dark:text-slate-400 truncate"
									title={entry.reason ?? 'closed'}
								>
									{entry.reason ?? 'closed'}
								</span>
							</li>
						{/each}
					</ul>
				</details>
			{/if}
		{/if}
	</div>
</div>
