<!--
	Network — the shell around the network tools.

	Like the DB Client modal, the frame stays put and the features live inside
	it: a rail lists what this modal can do, the main area renders the active
	one. Diagnostics is the first tenant; DNS/hosts or an API client can slot in
	by adding a panel and a feature entry without touching this shell.
-->
<script lang="ts">
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import Modal from '$frontend/components/common/overlay/Modal.svelte';
	import DiagnosticsPanel from './DiagnosticsPanel.svelte';
	import DnsPanel from './DnsPanel.svelte';
	import HttpPanel from './HttpPanel.svelte';
	import PortScanPanel from './PortScanPanel.svelte';
	import IpCheckPanel from './IpCheckPanel.svelte';
	import ArpPanel from './ArpPanel.svelte';
	import WhoisPanel from './WhoisPanel.svelte';
	import PingPanel from './PingPanel.svelte';
	import SpeedtestPanel from './SpeedtestPanel.svelte';
	import InterfacesPanel from './InterfacesPanel.svelte';
	import LanDiscoveryPanel from './LanDiscoveryPanel.svelte';
	import TraceroutePanel from './TraceroutePanel.svelte';
	import WifiPanel from './WifiPanel.svelte';
	import DhcpPanel from './DhcpPanel.svelte';
	import CertificatesPanel from './CertificatesPanel.svelte';
	import { NETWORK_GROUPS } from './features';
	import { networkStore, type NetworkFeatureId } from '$frontend/stores/features/network.svelte';

	interface Props {
		isOpen: boolean;
		onClose: () => void;
	}

	let { isOpen = $bindable(), onClose }: Props = $props();

	let query = $state('');
	let windowWidth = $state(typeof window !== 'undefined' ? window.innerWidth : 1024);
	let isMobileMenuOpen = $state(false);

	const isMobile = $derived(windowWidth < 768);
	const activeFeature = $derived(
		NETWORK_GROUPS.flatMap((group) => group.features).find(
			(feature) => feature.id === networkStore.activeFeature
		) ?? NETWORK_GROUPS[0].features[0]
	);

	const filteredGroups = $derived.by(() => {
		const term = query.trim().toLowerCase();
		if (!term) return NETWORK_GROUPS;
		return NETWORK_GROUPS.flatMap((group) => {
			if (group.name.toLowerCase().includes(term)) return [group];
			const features = group.features.filter((feature) =>
				[feature.label, feature.description, ...(feature.keywords ?? [])].some((text) =>
					text.toLowerCase().includes(term)
				)
			);
			return features.length > 0 ? [{ ...group, features }] : [];
		});
	});

	function handleResize(): void {
		windowWidth = window.innerWidth;
		if (windowWidth >= 768) isMobileMenuOpen = false;
	}

	function selectFeature(id: NetworkFeatureId): void {
		networkStore.setActiveFeature(id);
		if (isMobile) isMobileMenuOpen = false;
	}

	function handleClose(): void {
		isMobileMenuOpen = false;
		onClose();
	}
</script>

<svelte:window onresize={handleResize} />

<Modal
	bind:isOpen
	onClose={handleClose}
	bare
	mobileFullscreen
	ariaLabelledBy="network-title"
	className="flex flex-col w-full max-w-4xl h-[85dvh] max-h-[820px] bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-2xl overflow-hidden shadow-[0_25px_50px_-12px_rgba(0,0,0,0.25)] dark:shadow-[0_25px_50px_-12px_rgba(0,0,0,0.5)]"
>
	{#snippet children()}
		<header
			class="flex items-center justify-between gap-3 px-4 py-2.5 shrink-0 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900"
		>
			<div class="flex items-center gap-2.5 min-w-0">
				<Icon name="lucide:network" class="w-4 h-4 shrink-0 text-cyan-600 dark:text-cyan-400" />
				<span id="network-title" class="text-md font-bold text-slate-900 dark:text-slate-100">
					Network
				</span>
				<span class="hidden sm:block text-xs text-slate-500 dark:text-slate-500 truncate">
					from this machine
				</span>
			</div>
			<button
				type="button"
				class="flex items-center justify-center w-11 h-11 md:w-9 md:h-9 shrink-0 bg-transparent border-none rounded-lg text-slate-500 cursor-pointer transition-all duration-150 hover:bg-violet-500/10"
				onclick={handleClose}
				aria-label="Close"
			>
				<Icon name="lucide:x" class="w-5 h-5" />
			</button>
		</header>

		{#if isMobile}
			<div class="shrink-0 border-b border-slate-200 bg-white px-3 py-2 dark:border-slate-800 dark:bg-slate-900">
				<button
					type="button"
					class="flex min-h-11 w-full items-center gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3 text-left transition-colors hover:border-violet-500/40 hover:bg-violet-500/5 dark:border-slate-800 dark:bg-slate-950 dark:hover:border-violet-500/40 dark:hover:bg-violet-500/5"
					onclick={() => (isMobileMenuOpen = !isMobileMenuOpen)}
					aria-expanded={isMobileMenuOpen}
					aria-controls="network-tool-navigation"
				>
					<Icon name={activeFeature.icon} class="h-4 w-4 shrink-0 text-violet-600 dark:text-violet-400" />
					<span class="min-w-0 flex-1 truncate text-xs font-semibold text-slate-800 dark:text-slate-100">
						{activeFeature.label}
					</span>
					<span class="text-[11px] font-medium text-violet-600 dark:text-violet-400">Change tool</span>
					<Icon
						name={isMobileMenuOpen ? 'lucide:chevron-up' : 'lucide:chevron-down'}
						class="h-4 w-4 shrink-0 text-slate-500 dark:text-slate-400"
					/>
				</button>
			</div>
		{/if}

		<div class="relative flex flex-1 min-h-0">
			<aside
				id="network-tool-navigation"
				class="absolute inset-y-0 left-0 z-30 flex w-[min(20rem,88vw)] shrink-0 flex-col border-r border-slate-200 bg-white shadow-[4px_0_20px_rgba(0,0,0,0.15)] transition-transform duration-200 ease-out dark:border-slate-800 dark:bg-slate-900 dark:shadow-[4px_0_20px_rgba(0,0,0,0.3)]
					{isMobile && !isMobileMenuOpen ? '-translate-x-full' : 'translate-x-0'}
					md:static md:inset-auto md:z-auto md:w-56 md:translate-x-0 md:shadow-none md:transition-none"
				aria-hidden={isMobile && !isMobileMenuOpen}
				inert={isMobile && !isMobileMenuOpen}
			>
				<div class="p-2 pb-1">
					<div
						class="flex h-11 md:h-8 items-center gap-1.5 px-2 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800"
					>
						<Icon name="lucide:search" class="w-3.5 h-3.5 shrink-0 text-slate-400" />
						<input
							type="text"
							class="flex-1 min-w-0 bg-transparent border-none outline-none text-base md:text-xs text-slate-800 dark:text-slate-200 placeholder:text-slate-400"
							placeholder="Search tools"
							aria-label="Search network tools"
							bind:value={query}
							onkeydown={(event) => {
								if (event.key === 'Escape') query = '';
							}}
							autocapitalize="off"
							autocomplete="off"
							spellcheck={false}
						/>
						{#if query}
							<button
								type="button"
								class="flex items-center justify-center w-10 h-10 md:w-4 md:h-4 shrink-0 bg-transparent border-none rounded text-slate-400 cursor-pointer hover:text-slate-700 dark:hover:text-slate-200"
								onclick={() => (query = '')}
								aria-label="Clear search"
							>
								<Icon name="lucide:x" class="w-3 h-3" />
							</button>
						{/if}
					</div>
				</div>
				<nav
					class="flex flex-1 min-h-0 flex-col gap-1 overflow-y-auto p-2 pt-1"
					aria-label="Network tools"
				>
					{#if filteredGroups.length === 0}
						<p class="px-2 py-2 text-[11px] text-slate-500 dark:text-slate-400">
							No tools match “{query.trim()}”.
						</p>
					{:else}
						{#each filteredGroups as group, groupIndex (group.name)}
							{#if groupIndex > 0}
								<div
									class="mx-2 my-1 border-t border-slate-200 dark:border-slate-800"
									aria-hidden="true"
								></div>
							{/if}
							<div class="flex shrink-0 flex-col gap-1">
								<div class="px-2.5 pb-1 text-[10px] font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
									{group.name}
								</div>
								{#each group.features as feature (feature.id)}
									{@const active = networkStore.activeFeature === feature.id}
									<button
										type="button"
										class="flex min-h-11 md:min-h-0 w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs font-medium transition-colors duration-150
											{active
											? 'bg-violet-500/10 text-violet-600 dark:text-violet-400'
											: 'text-slate-600 dark:text-slate-400 hover:bg-violet-500/10 hover:text-slate-900 dark:hover:text-slate-100'}"
										onclick={() => selectFeature(feature.id)}
										aria-current={active ? 'page' : undefined}
									>
										<Icon name={feature.icon} class="w-4 h-4 shrink-0" />
										<span class="flex min-w-0 flex-col">
											<span class="truncate">{feature.label}</span>
											<span class="text-[11px] font-normal leading-snug text-slate-500 dark:text-slate-400 md:truncate md:text-[10px]">
												{feature.description}
											</span>
										</span>
									</button>
								{/each}
							</div>
						{/each}
					{/if}
				</nav>
			</aside>

			{#if isMobile && isMobileMenuOpen}
				<button
					type="button"
					class="absolute inset-0 z-[25] cursor-default border-none bg-black/40 p-0 md:hidden"
					onclick={() => (isMobileMenuOpen = false)}
					aria-label="Close network tool menu"
				></button>
			{/if}

			<main class="relative z-0 flex min-w-0 flex-1 flex-col">
				{#if networkStore.activeFeature === 'diagnostics'}
					<DiagnosticsPanel />
				{:else if networkStore.activeFeature === 'dns'}
					<DnsPanel />
				{:else if networkStore.activeFeature === 'http'}
					<HttpPanel />
				{:else if networkStore.activeFeature === 'ports'}
					<PortScanPanel />
				{:else if networkStore.activeFeature === 'ip'}
					<IpCheckPanel />
				{:else if networkStore.activeFeature === 'arp'}
					<ArpPanel />
				{:else if networkStore.activeFeature === 'whois'}
					<WhoisPanel />
				{:else if networkStore.activeFeature === 'ping'}
					<PingPanel />
				{:else if networkStore.activeFeature === 'speed'}
					<SpeedtestPanel />
				{:else if networkStore.activeFeature === 'lan-discovery'}
					<LanDiscoveryPanel />
				{:else if networkStore.activeFeature === 'traceroute'}
					<TraceroutePanel />
				{:else if networkStore.activeFeature === 'wifi'}
					<WifiPanel />
				{:else if networkStore.activeFeature === 'dhcp'}
					<DhcpPanel />
				{:else if networkStore.activeFeature === 'certificates'}
					<CertificatesPanel />
				{:else}
					<InterfacesPanel />
				{/if}
			</main>
		</div>
	{/snippet}
</Modal>
