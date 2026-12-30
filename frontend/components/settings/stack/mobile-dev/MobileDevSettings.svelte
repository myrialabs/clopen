<script lang="ts">
	import { onMount } from 'svelte';
	import RefreshButton from '$frontend/components/common/display/RefreshButton.svelte';
	import Tabs from '$frontend/components/common/display/Tabs.svelte';
	import FlutterCommands from '$frontend/components/mobile-dev/FlutterCommands.svelte';
	import { mobileDevState, setMobileDevProjectTarget } from '$frontend/stores/features/mobile-dev.svelte';
	import { closeSettingsModal } from '$frontend/stores/ui/settings-modal.svelte';
	import { openMobileDevDialog } from '$frontend/stores/ui/quick-panels.svelte';
	import ws from '$frontend/utils/ws';
	import type { MobileDevInspection, MobileFvmState } from '$shared/types/mobile-dev';
	import type { IconName } from '$shared/types/ui/icons';
	import AndroidToolchain from './AndroidToolchain.svelte';
	import FlutterToolchain from './FlutterToolchain.svelte';

	type MobileDevTab = 'flutter' | 'android' | 'checks';

	let activeTab = $state<MobileDevTab>('flutter');
	let inspection = $state<MobileDevInspection | null>(null);
	let fvmState = $state<MobileFvmState | null>(null);
	let isLoading = $state(false);
	let isLoadingFvm = $state(false);
	let error = $state('');
	let fvmError = $state('');
	let request = 0;
	let fvmRequest = 0;
	const tabs: readonly { id: MobileDevTab; label: string; icon: IconName }[] = [
		{ id: 'flutter', label: 'Flutter', icon: 'lucide:layers' },
		{ id: 'android', label: 'Android & Java', icon: 'lucide:smartphone' },
		{ id: 'checks', label: 'Checks', icon: 'lucide:shield-check' }
	];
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
	}

	function selectAvd(name: string): void {
		setMobileDevProjectTarget(mobileDevState.projectTarget.projectId, mobileDevState.projectTarget.folderPath, name);
	}

	function openMobileDev(): void {
		closeSettingsModal();
		openMobileDevDialog();
	}

	onMount(() => {
		void refresh();
		const off = ws.on('stack:install-finished', (event) => {
			if (event.status === 'success' && event.tool.startsWith('mobile-')) void refresh();
		});
		return () => {
			request++;
			fvmRequest++;
			off();
		};
	});
</script>

<div class="flex flex-col gap-4 py-1" aria-labelledby="mobile-dev-heading">
	<div>
		<h3 id="mobile-dev-heading" class="m-0 text-base font-bold text-slate-900 dark:text-slate-100">Mobile Development</h3>
		<p class="mt-1 text-sm text-slate-600 dark:text-slate-500">Flutter, Android tools &amp; emulators</p>
	</div>
	<div class="flex flex-col gap-3">
		<div class="flex flex-wrap items-center justify-between gap-2">
			<div class="min-w-0">
				<Tabs {tabs} active={activeTab} onChange={(id) => (activeTab = id)} label="Mobile development setup" />
			</div>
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
</div>
