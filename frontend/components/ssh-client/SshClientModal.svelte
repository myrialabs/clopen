<!--
	SSH Client — saved hosts in the sidebar, and per host a remote shell, an SFTP
	file browser, its listening ports, its containers, port forwarding, and the
	host's connection/key overview.

	Laid out like the DB Client modal so the two read as one family: sidebar list
	on the left, the active view on the right and the choice of view in the header.
	A phone shows the hosts first, then the host that was picked.
-->
<script lang="ts">
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import SideMenuModal from '$frontend/components/common/overlay/SideMenuModal.svelte';
	import { viewport } from '$frontend/stores/ui/viewport.svelte';
	import HostList from './sidebar/HostList.svelte';
	import TerminalPane from './main/TerminalPane.svelte';
	import FileBrowser from './main/FileBrowser.svelte';
	import ForwardsPanel from './main/ForwardsPanel.svelte';
	import PortsPanel from './main/PortsPanel.svelte';
	import ContainersPanel from './main/ContainersPanel.svelte';
	import HostOverview from './main/HostOverview.svelte';
	import { sshClientStore, type SshView } from '$frontend/stores/features/ssh-client.svelte';
	import { debug } from '$shared/utils/logger';
	import type { IconName } from '$shared/types/ui/icons';

	interface Props {
		isOpen: boolean;
		onClose: () => void;
	}

	let { isOpen = $bindable(), onClose }: Props = $props();

	/** On a phone: the hosts, not the one that was picked. */
	let menuOpen = $state(true);
	let hostList = $state<HostList | null>(null);
	/**
	 * Heavy panes (xterm, Monaco) mount only after the open transition has
	 * finished — building them in the same flush makes the modal jump into place
	 * instead of scaling in.
	 */
	let contentReady = $state(false);

	const isPhone = $derived(viewport.isPhone);
	const activeConnection = $derived(sshClientStore.activeConnection);
	const view = $derived(activeConnection ? sshClientStore.getView(activeConnection.id) : null);
	const activeView = $derived(view?.activeView ?? 'terminal');
	const address = $derived(activeConnection ? `${activeConnection.username}@${activeConnection.host}` : undefined);
	const connected = $derived(sshClientStore.isConnected(activeConnection?.id));
	const health = $derived(activeConnection ? sshClientStore.health[activeConnection.id] : null);
	// Terminal, Files, Ports and Containers all run against the host itself, so
	// they need a live transport; Forwards and Host are settings pages and stay
	// readable while the host is disconnected.
	const viewNeedsConnection = $derived(
		activeView === 'terminal' ||
			activeView === 'files' ||
			activeView === 'ports' ||
			activeView === 'containers'
	);

	let connecting = $state(false);

	async function connectActive(): Promise<void> {
		if (!activeConnection) return;
		connecting = true;
		try {
			await sshClientStore.activate(activeConnection.id);
		} catch (error) {
			debug.warn('ssh', 'Could not connect:', error);
		} finally {
			connecting = false;
		}
	}

	const VIEWS: Array<{ id: SshView; label: string; icon: IconName }> = [
		{ id: 'terminal', label: 'Terminal', icon: 'lucide:terminal' },
		{ id: 'files', label: 'Files', icon: 'lucide:folder' },
		{ id: 'ports', label: 'Ports', icon: 'lucide:cable' },
		{ id: 'containers', label: 'Containers', icon: 'lucide:container' },
		{ id: 'forwards', label: 'Forwards', icon: 'lucide:arrow-left-right' },
		{ id: 'overview', label: 'Host', icon: 'lucide:info' }
	];

	$effect(() => {
		if (!isOpen) {
			contentReady = false;
			return;
		}
		sshClientStore.list().catch((error) => {
			debug.error('ssh', 'Could not load SSH hosts:', error);
		});
		sshClientStore.loadKnownHosts().catch(() => {
			// Not fatal — the overview simply shows no recorded key.
		});
	});

	// Without a host there is nothing to show but the list of them.
	$effect(() => {
		if (!activeConnection) menuOpen = true;
	});
</script>

{#snippet views()}
	{#if activeConnection}
		{@const id = activeConnection.id}
		{#each VIEWS as entry (entry.id)}
			<button
				type="button"
				title={entry.label}
				aria-pressed={activeView === entry.id}
				class="flex items-center gap-1.5 px-2.5 sm:px-3 h-7 pointer-coarse:h-9 rounded-md text-xs font-semibold transition-colors cursor-pointer shrink-0
					{activeView === entry.id
					? 'bg-violet-500/10 text-violet-700 dark:text-violet-300'
					: 'text-slate-500 dark:text-slate-400 hover:text-slate-700 hover:bg-slate-100 dark:hover:text-slate-100 dark:hover:bg-slate-800'}"
				onclick={() => sshClientStore.setView(id, entry.id)}
			>
				<Icon name={entry.icon} class="w-3.5 h-3.5" />
				<span>{entry.label}</span>
			</button>
		{/each}
	{/if}
{/snippet}

{#snippet controls()}
	{#if activeConnection}
		<div class="w-px h-5 mr-1 shrink-0 bg-slate-200 dark:bg-slate-800"></div>
		<div class="flex items-center gap-1 flex-1 min-w-0 overflow-x-auto no-scrollbar">
			{@render views()}
		</div>
		<div class="hidden xl:flex items-center gap-1.5 px-2 max-w-1/3">
			<span
				class="w-1.5 h-1.5 rounded-full shrink-0 {connected
					? 'bg-emerald-500'
					: health?.hostKeyChanged
						? 'bg-amber-500'
						: health && !health.suspended
							? 'bg-red-500'
							: 'bg-slate-400'}"
			></span>
			<span class="text-xs text-slate-400 dark:text-slate-500 font-mono truncate">{address}</span>
		</div>
	{/if}
{/snippet}

<SideMenuModal
	{isOpen}
	{onClose}
	onOpened={() => (contentReady = true)}
	frame="wide"
	title="SSH Client"
	icon="lucide:server"
	bind:menuOpen
	menuTitle={hostList?.formTitle()}
	pageTitle={activeConnection?.name ?? 'SSH Client'}
	pageSubtitle={address}
	onMenuBack={() => hostList?.back() ?? false}
	{controls}
>
	{#snippet menu()}
		<HostList bind:this={hostList} onSelect={() => (menuOpen = false)} />
	{/snippet}

	<!-- @container: the panes inside size themselves against this area, which is
	     the window minus the hosts. -->
	<div class="@container flex-1 flex flex-col min-w-0 min-h-0">
{#if activeConnection}
		<div class="flex-1 min-h-0 p-3 flex flex-col gap-2">
			<!-- On a wide screen the choice of view is in the header. -->
			{#if isPhone}
				<div class="flex items-center gap-1 shrink-0 bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-1 min-w-0 overflow-x-auto no-scrollbar">
					{@render views()}
				</div>
			{/if}

			<!-- Active view. Keyed on the connection so switching hosts tears the
			     pane down rather than reusing it against the wrong host. -->
			<div
				class="flex-1 min-h-0 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden flex flex-col"
			>
				{#if !contentReady}
					<div class="flex-1 flex items-center justify-center text-xs text-slate-500">
						Loading…
					</div>
				{:else if viewNeedsConnection && !connected}
					<!-- Disconnect has to mean something: the panes that need the
					     transport stay closed until the host is opened again. -->
					<div class="flex-1 flex flex-col items-center justify-center gap-3 p-6 text-center">
						<Icon name="lucide:unplug" class="w-10 h-10 text-slate-300 dark:text-slate-600" />
						<p class="text-sm text-slate-600 dark:text-slate-300 m-0">
							{health?.suspended
								? 'This host is disconnected.'
								: health?.error
									? 'Could not connect to this host.'
									: 'Not connected to this host yet.'}
						</p>
						{#if health?.error}
							<p
								class="max-w-lg text-xs text-red-600 dark:text-red-400 m-0 whitespace-pre-wrap wrap-anywhere"
							>
								{health.error}
							</p>
						{/if}
						<button
							type="button"
							class="flex items-center gap-2 px-3.5 py-2 text-sm rounded-md bg-violet-600 hover:bg-violet-700 text-white disabled:opacity-50"
							onclick={connectActive}
							disabled={connecting}
						>
							<Icon name="lucide:plug" class="w-4 h-4" />
							{connecting ? 'Connecting…' : 'Connect'}
						</button>
						{#if health?.hostKeyChanged}
							<button
								type="button"
								class="text-xs text-violet-600 dark:text-violet-400 underline"
								onclick={() => sshClientStore.setView(activeConnection.id, 'overview')}
							>
								Review the host key
							</button>
						{/if}
					</div>
				{:else}
					{#key activeConnection.id}
						{#if activeView === 'terminal'}
							<TerminalPane connectionId={activeConnection.id} />
						{:else if activeView === 'files'}
							<FileBrowser connectionId={activeConnection.id} />
						{:else if activeView === 'ports'}
							<PortsPanel connectionId={activeConnection.id} />
						{:else if activeView === 'containers'}
							<ContainersPanel connectionId={activeConnection.id} />
						{:else if activeView === 'forwards'}
							<ForwardsPanel connectionId={activeConnection.id} />
						{:else}
							<HostOverview connection={activeConnection} />
						{/if}
					{/key}
				{/if}
			</div>
		</div>
{:else}
		<div class="flex-1 flex flex-col items-center justify-center gap-3 text-slate-500 p-6">
			<Icon name="lucide:server" class="w-10 h-10 opacity-30" />
			<p class="text-sm m-0">Select a host to open a shell, browse its files, or forward a port.</p>
		</div>
{/if}
	</div>
</SideMenuModal>
