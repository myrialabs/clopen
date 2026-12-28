<!--
	WHOIS / ASN — who owns this address space, domain or autonomous system.

	Backed by RDAP (JSON over HTTPS) rather than the local `whois` binary, so the
	answer comes from the registry that owns the resource and works the same on
	every platform.
-->
<script lang="ts">
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import NetworkBar from './NetworkBar.svelte';
	import { networkWhoisStore as store } from '$frontend/stores/features/network-whois.svelte';

	const report = $derived(store.report);

	const KIND_LABEL: Record<string, string> = {
		domain: 'Domain',
		ip: 'IP / network',
		asn: 'Autonomous system'
	};
</script>

<NetworkBar
	bind:value={store.query}
	placeholder="example.com, 1.1.1.1 or AS13335"
	actionLabel="Look up"
	isRunning={store.isRunning}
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

		{#if !report}
			<div class="flex flex-col items-center gap-2 py-14 text-center">
				<Icon name="lucide:id-card" class="w-8 h-8 text-slate-300 dark:text-slate-700" />
				<p class="text-xs text-slate-500 dark:text-slate-400 max-w-xs">
					Look up registration data for a domain, an IP address or an AS number.
				</p>
				<p class="text-[11px] text-slate-400 dark:text-slate-500 max-w-xs">
					Type <code class="font-mono">example.com</code>,
					<code class="font-mono">1.1.1.1</code> or <code class="font-mono">AS13335</code>.
				</p>
			</div>
		{:else}
			<div class="flex items-center gap-2 px-1 text-[11px] text-slate-500 dark:text-slate-400">
				<span class="font-mono truncate">{report.query}</span>
				<span class="shrink-0">·</span>
				<span class="shrink-0">{KIND_LABEL[report.kind] ?? report.kind}</span>
				<span class="shrink-0">·</span>
				<span class="shrink-0">{report.ms} ms</span>
			</div>

			{#if report.error}
				<div
					class="flex items-start gap-2 px-3 py-2 rounded-lg bg-amber-500/10 border border-amber-500/20 text-xs text-amber-700 dark:text-amber-300"
				>
					<Icon name="lucide:triangle-alert" class="w-3.5 h-3.5 shrink-0 mt-0.5" />
					<span class="min-w-0 break-words">{report.error}</span>
				</div>
			{:else}
				<section
					class="flex flex-col gap-2 p-3 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800"
				>
					<div class="flex items-center gap-2 min-w-0">
						<Icon name="lucide:id-card" class="w-4 h-4 shrink-0 text-violet-500" />
						<span class="text-xs font-semibold text-slate-800 dark:text-slate-200 break-words">
							{report.title ?? report.query}
						</span>
					</div>
					{#if report.fields.length}
						<dl class="flex flex-col divide-y divide-slate-100 dark:divide-slate-800 text-[11px]">
							{#each report.fields as field (field.label + field.value)}
								<div class="grid grid-cols-[minmax(0,8rem)_minmax(0,1fr)] gap-2 py-1.5">
									<dt class="text-slate-500 dark:text-slate-400">{field.label}</dt>
									<dd class="font-mono text-slate-800 dark:text-slate-200 break-all">
										{field.value}
									</dd>
								</div>
							{/each}
						</dl>
					{:else}
						<p class="text-[11px] text-slate-500 dark:text-slate-400">
							The registry returned no descriptive fields.
						</p>
					{/if}
					{#if report.statuses.length}
						<div class="flex flex-wrap gap-1 pt-1">
							{#each report.statuses as status (status)}
								<span
									class="px-1.5 py-0.5 rounded-md bg-violet-500/10 font-mono text-[10px] text-violet-700 dark:text-violet-300"
								>
									{status}
								</span>
							{/each}
						</div>
					{/if}
					{#if report.link}
						<a
							class="inline-flex items-center gap-1.5 text-[11px] text-violet-600 dark:text-violet-400 hover:underline"
							href={report.link}
							target="_blank"
							rel="noopener noreferrer"
						>
							<Icon name="lucide:external-link" class="w-3 h-3 shrink-0" />
							Registry record
						</a>
					{/if}
				</section>

				{#if report.entities.length}
					<section
						class="flex flex-col gap-2 p-3 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800"
					>
						<div class="flex items-center gap-2">
							<Icon name="lucide:waypoints" class="w-4 h-4 shrink-0 text-slate-500" />
							<span class="text-xs font-semibold text-slate-800 dark:text-slate-200">
								Contacts ({report.entities.length})
							</span>
						</div>
						<ul class="flex flex-col divide-y divide-slate-100 dark:divide-slate-800">
							{#each report.entities as entity (entity.role + entity.name)}
								<li
									class="grid grid-cols-[6.5rem_minmax(0,1fr)] items-baseline gap-x-2 py-1.5 min-w-0"
								>
									<span
										class="justify-self-start px-1.5 py-0.5 rounded-md bg-slate-100 dark:bg-slate-800 font-mono text-[10px] text-slate-600 dark:text-slate-400 truncate max-w-full"
										title={entity.role}
									>
										{entity.role}
									</span>
									<span class="text-[11px] text-slate-800 dark:text-slate-200 break-words min-w-0">
										{entity.name}
									</span>
								</li>
							{/each}
						</ul>
					</section>
				{/if}

				{#if report.emails.length}
					<section
						class="flex flex-col gap-2 p-3 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800"
					>
						<div class="flex items-center gap-2">
							<Icon name="lucide:mail" class="w-4 h-4 shrink-0 text-slate-500" />
							<span class="text-xs font-semibold text-slate-800 dark:text-slate-200">
								Contact emails ({report.emails.length})
							</span>
						</div>
						<ul class="flex flex-col divide-y divide-slate-100 dark:divide-slate-800">
							{#each report.emails as email (email.address)}
								<li
									class="grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-2 py-1.5 min-w-0"
								>
									<a
										class="font-mono text-[11px] text-violet-600 dark:text-violet-400 hover:underline truncate min-w-0"
										href="mailto:{email.address}"
										title={email.address}
									>
										{email.address}
									</a>
									<span
										class="px-1.5 py-0.5 rounded-md bg-slate-100 dark:bg-slate-800 font-mono text-[10px] text-slate-600 dark:text-slate-400"
									>
										{email.role}
									</span>
								</li>
							{/each}
						</ul>
					</section>
				{/if}

				{#if report.nameservers.length}
					<section
						class="flex flex-col gap-2 p-3 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800"
					>
						<div class="flex items-center gap-2">
							<Icon name="lucide:server" class="w-4 h-4 shrink-0 text-slate-500" />
							<span class="text-xs font-semibold text-slate-800 dark:text-slate-200">
								Nameservers ({report.nameservers.length})
							</span>
						</div>
						<ul class="flex flex-col divide-y divide-slate-100 dark:divide-slate-800">
							{#each report.nameservers as nameserver (nameserver)}
								<li class="py-1.5 font-mono text-[11px] text-slate-700 dark:text-slate-300 break-all">
									{nameserver}
								</li>
							{/each}
						</ul>
					</section>
				{/if}
			{/if}
		{/if}
	</div>
</div>
