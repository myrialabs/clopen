<script lang="ts">
	import { onMount, tick } from 'svelte';
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import RefreshButton from '$frontend/components/common/display/RefreshButton.svelte';
	import FlutterCommands from '$frontend/components/mobile-dev/FlutterCommands.svelte';
	import { mobileDevState, setMobileDevProjectTarget } from '$frontend/stores/features/mobile-dev.svelte';
	import { closeSettingsModal, settingsModalState } from '$frontend/stores/ui/settings-modal.svelte';
	import { openMobileDevDialog } from '$frontend/stores/ui/quick-panels.svelte';
	import ws from '$frontend/utils/ws';
	import type { MobileDevInspection, MobileFvmState } from '$shared/types/mobile-dev';
	import AndroidToolchain from './AndroidToolchain.svelte';
	import FlutterToolchain from './FlutterToolchain.svelte';

	let section = $state<HTMLElement | null>(null);
	let expanded = $state(false);
	let activeTab = $state<'flutter' | 'android' | 'checks'>('flutter');
	let inspection = $state<MobileDevInspection | null>(null);
	let fvmState = $state<MobileFvmState | null>(null);
	let isLoading = $state(false);
	let isLoadingFvm = $state(false);
	let error = $state('');
	let fvmError = $state('');
	let request = 0;
	let fvmRequest = 0;
	let focusRequested = false;
	const tabs = [
		{ id: 'flutter', label: 'Flutter' },
		{ id: 'android', label: 'Android & Java' },
		{ id: 'checks', label: 'Checks & licenses' }
	] as const;
	const selectedAvd = $derived(
		inspection?.emulator.avds.includes(mobileDevState.projectTarget.avdName)
			? mobileDevState.projectTarget.avdName
			: inspection?.emulator.avds[0] ?? ''
	);

	async function refreshFvm(): Promise<void> {
		const current = ++fvmRequest;
		isLoadingFvm = true;
		fvmError = '';
		try {
			const result = await ws.http('mobile-dev:fvm-state', {});
			if (current === fvmRequest) fvmState = result;
		} catch (cause) {
			if (current === fvmRequest) fvmError = cause instanceof Error ? cause.message : String(cause);
		} finally {
			if (current === fvmRequest) isLoadingFvm = false;
		}
	}

	async function refreshInspection(): Promise<void> {
		const current = ++request;
		isLoading = true;
		error = '';
		try {
			const result = await ws.http('mobile-dev:inspect', {});
			if (current === request) inspection = result;
		} catch (cause) {
			if (current === request) error = cause instanceof Error ? cause.message : String(cause);
		} finally {
			if (current === request) isLoading = false;
		}
	}

	async function refresh(): Promise<void> {
		await Promise.all([refreshInspection(), refreshFvm()]);
		if (focusRequested) {
			focusRequested = false;
			await scrollToSection();
		}
	}

	async function scrollToSection(): Promise<void> {
		await tick();
		section?.scrollIntoView({ block: 'start', behavior: 'auto' });
	}

	function selectAvd(name: string): void {
		setMobileDevProjectTarget(mobileDevState.projectTarget.projectId, mobileDevState.projectTarget.folderPath, name);
	}

	function openMobileDev(): void {
		closeSettingsModal();
		openMobileDevDialog();
	}

	$effect(() => {
		if (expanded) void refresh();
	});
	$effect(() => {
		if (settingsModalState.installFocus !== 'mobile-dev' || !section) return;
		settingsModalState.installFocus = null;
		focusRequested = true;
		expanded = true;
		if (
			['doctor', 'licenses'].includes(mobileDevState.flutterRunAction ?? '') &&
			['running', 'stopping'].includes(mobileDevState.flutterRunStatus ?? '')
		)
			activeTab = 'checks';
		void scrollToSection();
	});
	onMount(() => {
		const off = ws.on('stack:install-finished', (event) => {
			if (expanded && event.status === 'success' && event.tool.startsWith('mobile-')) void refresh();
		});
		return () => {
			request++;
			fvmRequest++;
			off();
		};
	});
</script>

<section bind:this={section} class="space-y-3" aria-labelledby="stack-mobile-dev-heading">
	<button type="button" class="flex w-full items-center justify-between gap-3 rounded-md py-1 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500" onclick={() => (expanded = !expanded)} aria-expanded={expanded} aria-controls="stack-mobile-dev-content">
		<div>
			<h4 id="stack-mobile-dev-heading" class="text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">Mobile development</h4>
			<p class="mt-1 text-xs text-slate-500 dark:text-slate-400">Flutter SDKs, Android tools, Java, and environment paths.</p>
		</div>
		<Icon name="lucide:chevron-down" class={`h-4 w-4 shrink-0 text-slate-400 transition-transform ${expanded ? 'rotate-180' : ''}`} />
	</button>
	{#if expanded}
		<div id="stack-mobile-dev-content" class="space-y-4 border-t border-slate-200 pt-3 dark:border-slate-800">
			<div class="flex flex-wrap items-center gap-1 border-b border-slate-200 dark:border-slate-800" aria-label="Mobile development setup">
				{#each tabs as tab (tab.id)}
					<button type="button" class={`min-h-9 border-b-2 px-2.5 py-2 text-xs font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500 ${activeTab === tab.id ? 'border-violet-600 text-violet-700 dark:text-violet-300' : 'border-transparent text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200'}`} aria-pressed={activeTab === tab.id} onclick={() => (activeTab = tab.id)}>{tab.label}</button>
				{/each}
				<div class="ml-auto"><RefreshButton isLoading={isLoading || isLoadingFvm} onRefresh={refresh} label="Refresh mobile development tools" /></div>
			</div>
			{#if error}<p class="text-xs text-rose-600 dark:text-rose-400" role="alert">{error}</p>{/if}
			<div hidden={activeTab !== 'flutter'}>
				<FlutterToolchain {inspection} {fvmState} {isLoadingFvm} fvmLoadError={fvmError} isActive={activeTab === 'flutter'} onRefreshFvm={refreshFvm} />
			</div>
			<div hidden={activeTab !== 'android'}>
				<AndroidToolchain {inspection} {isLoading} isActive={activeTab === 'android'} {selectedAvd} {selectAvd} onRefresh={refreshInspection} />
			</div>
			<div hidden={activeTab !== 'checks'}>
				<FlutterCommands scope="toolchain" {inspection} {fvmState} onOpenOther={openMobileDev} />
			</div>
		</div>
	{/if}
</section>
