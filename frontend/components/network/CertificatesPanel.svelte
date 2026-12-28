<!--
	Certificates — expiry and presented chain for several targets in one run.

	Each target gets its own bounded handshake; trust is reported as this
	machine sees it, not enforced, so the chain is visible even when local CAs
	would refuse it.
-->
<script lang="ts">
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import { networkCertsStore as store } from '$frontend/stores/features/network-certs.svelte';
	import type { CertCheckEntry, CertCheckStatus } from '$shared/types/network';

	const TONE: Record<CertCheckStatus, string> = {
		ok: 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400',
		warn: 'bg-amber-500/10 text-amber-600 dark:text-amber-400',
		fail: 'bg-rose-500/10 text-rose-600 dark:text-rose-400',
		error: 'bg-slate-500/10 text-slate-500 dark:text-slate-400'
	};

	const report = $derived(store.report);
	const expanded = $state<Record<string, boolean>>({});

	function date(iso: string | null): string {
		return iso ? new Date(iso).toLocaleDateString() : 'unknown';
	}

	function submit(event: SubmitEvent): void {
		event.preventDefault();
		void store.run();
	}

	function toggle(entry: CertCheckEntry): void {
		const key = `${entry.target}:${entry.port}`;
		expanded[key] = !expanded[key];
	}

	function statusLabel(entry: CertCheckEntry): string {
		if (entry.status === 'ok') return 'ok';
		if (entry.status === 'warn') return entry.trusted ? 'expiring soon' : 'untrusted';
		if (entry.status === 'fail') return 'expired';
		return 'error';
	}
</script>

<form
	class="flex flex-col gap-2 px-3 py-2 shrink-0 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900"
	onsubmit={submit}
>
	<textarea
		class="w-full min-h-[4.5rem] resize-y px-2.5 py-2 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 outline-none text-xs font-mono text-slate-800 dark:text-slate-200 placeholder:text-slate-400 focus:border-violet-500/60"
		placeholder="example.com, example.org:8443, https://a.dev"
		bind:value={store.targets}
		autocapitalize="off"
		autocomplete="off"
		spellcheck={false}
	></textarea>
	<div class="flex items-center justify-between gap-2">
		<span class="text-[11px] text-slate-500 dark:text-slate-400">
			Up to 12 targets · one per line, comma or semicolon
		</span>
		<button
			type="submit"
			class="flex items-center justify-center gap-1.5 h-8 px-3 shrink-0 bg-violet-600 border-none rounded-lg text-xs font-medium text-white cursor-pointer transition-all duration-150 hover:bg-violet-700 disabled:opacity-50 disabled:cursor-default"
			disabled={store.running || !store.targets.trim()}
		>
			<Icon
				name={store.running ? 'lucide:loader-circle' : 'lucide:play'}
				class="w-3.5 h-3.5 {store.running ? 'animate-spin' : ''}"
			/>
			{store.running ? 'Checking' : 'Check'}
		</button>
	</div>
</form>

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
				<Icon name="lucide:shield-check" class="w-8 h-8 text-slate-300 dark:text-slate-700" />
				<p class="text-xs text-slate-500 dark:text-slate-400 max-w-xs">
					Check expiry, trust and chain for several targets at once.
				</p>
			</div>
		{:else if store.running && !report}
			<div class="flex flex-col items-center gap-2 py-14 text-center">
				<Icon name="lucide:loader-circle" class="w-7 h-7 animate-spin text-violet-500" />
				<p class="text-xs text-slate-500 dark:text-slate-400">Checking certificates…</p>
			</div>
		{:else if report}
			<div
				class="flex items-center justify-between gap-2 px-1 text-[11px] text-slate-500 dark:text-slate-400"
			>
				<div class="flex items-center gap-2">
					<span class="px-1.5 py-0.5 rounded-md bg-emerald-500/10 text-emerald-700 dark:text-emerald-300">
						{report.ok} ok
					</span>
					<span class="px-1.5 py-0.5 rounded-md bg-amber-500/10 text-amber-700 dark:text-amber-300">
						{report.warn} warn
					</span>
					<span class="px-1.5 py-0.5 rounded-md bg-rose-500/10 text-rose-700 dark:text-rose-300">
						{report.fail} fail
					</span>
				</div>
				<span class="shrink-0">{report.ms} ms</span>
			</div>

			<div class="flex flex-col gap-2">
				{#each report.entries as entry (`${entry.target}:${entry.port}`)}
					{@const key = `${entry.target}:${entry.port}`}
					<section
						class="flex flex-col gap-2 p-3 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800"
					>
						<div class="flex items-center gap-2 min-w-0">
							<Icon
								name={entry.status === 'ok'
									? 'lucide:badge-check'
									: entry.status === 'error'
										? 'lucide:circle-x'
										: 'lucide:triangle-alert'}
								class="w-4 h-4 shrink-0 {entry.status === 'ok'
									? 'text-emerald-500'
									: entry.status === 'error'
										? 'text-slate-400'
										: 'text-amber-500'}"
							/>
							<span class="font-mono text-xs text-slate-800 dark:text-slate-200 truncate">
								{entry.host}:{entry.port}
							</span>
							<span
								class="ml-auto shrink-0 px-1.5 py-0.5 rounded-md text-[10px] font-semibold {TONE[
									entry.status
								]}"
							>
								{statusLabel(entry)}
							</span>
						</div>

						{#if entry.error}
							<p class="text-[11px] text-rose-700 dark:text-rose-300 break-words">{entry.error}</p>
						{/if}

						{#if entry.subject || entry.issuer}
							<dl class="grid grid-cols-2 gap-x-4 gap-y-1 text-[11px]">
								<div class="flex flex-col min-w-0">
									<dt class="text-slate-500 dark:text-slate-400">Subject</dt>
									<dd class="text-slate-800 dark:text-slate-200 truncate" title={entry.subject ?? ''}>
										{entry.subject ?? '—'}
									</dd>
								</div>
								<div class="flex flex-col min-w-0">
									<dt class="text-slate-500 dark:text-slate-400">Issuer</dt>
									<dd class="text-slate-800 dark:text-slate-200 truncate" title={entry.issuer ?? ''}>
										{entry.issuer ?? '—'}
									</dd>
								</div>
								<div class="flex flex-col min-w-0">
									<dt class="text-slate-500 dark:text-slate-400">Valid until</dt>
									<dd class="text-slate-800 dark:text-slate-200">
										{date(entry.validTo)}
										{#if entry.daysRemaining !== null}
											<span class="text-slate-500 dark:text-slate-400">
												({entry.daysRemaining < 0
													? `${Math.abs(entry.daysRemaining)}d ago`
													: `${entry.daysRemaining}d left`})
											</span>
										{/if}
									</dd>
								</div>
								<div class="flex flex-col min-w-0">
									<dt class="text-slate-500 dark:text-slate-400">TLS / trust</dt>
									<dd class="text-slate-800 dark:text-slate-200">
										{entry.protocol ?? '—'} · {entry.trusted ? 'trusted' : 'untrusted'}
									</dd>
								</div>
							</dl>
						{/if}

						{#if entry.san.length}
							<p class="flex items-baseline gap-1 text-[11px] text-slate-500 dark:text-slate-400 min-w-0">
								<span class="shrink-0">SAN</span>
								<span class="break-words">{entry.san.slice(0, 6).join(', ')}{entry.san.length > 6
									? ` +${entry.san.length - 6} more`
									: ''}</span>
							</p>
						{/if}

						{#if entry.chain.length > 1}
							<button
								type="button"
								class="flex items-center gap-1 self-start h-6 px-1.5 rounded-md bg-transparent border-none text-[11px] font-medium text-violet-600 dark:text-violet-400 cursor-pointer hover:bg-violet-500/10"
								onclick={() => toggle(entry)}
								aria-expanded={Boolean(expanded[key])}
							>
								<Icon
									name={expanded[key] ? 'lucide:chevron-up' : 'lucide:chevron-down'}
									class="w-3 h-3"
								/>
								Chain ({entry.chain.length})
							</button>
							{#if expanded[key]}
								<ol class="flex flex-col gap-1 pl-2 border-l border-slate-200 dark:border-slate-800">
									{#each entry.chain as cert, index (index)}
										<li class="flex flex-col text-[11px] min-w-0">
											<span class="text-slate-800 dark:text-slate-200 truncate">
												{index + 1}. {cert.subject ?? 'unknown'}
												{#if cert.isCA}
													<span class="text-[10px] text-slate-400">CA</span>
												{/if}
											</span>
											<span class="text-slate-500 dark:text-slate-400 truncate">
												issued by {cert.issuer ?? 'unknown'} · until {date(cert.validTo)}
											</span>
										</li>
									{/each}
								</ol>
							{/if}
						{/if}
					</section>
				{/each}
			</div>
		{/if}
	</div>
</div>
