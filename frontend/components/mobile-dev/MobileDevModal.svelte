<script lang="ts">
	import { onMount } from 'svelte';
	import RefreshButton from '$frontend/components/common/display/RefreshButton.svelte';
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import Modal from '$frontend/components/common/overlay/Modal.svelte';
	import ws from '$frontend/utils/ws';
	import FlutterProjectPicker from './FlutterProjectPicker.svelte';
	import FlutterRunControls from './FlutterRunControls.svelte';
	import FlutterCommands from './FlutterCommands.svelte';
	import Button from '$frontend/components/common/display/Button.svelte';
	import { openSettingsModal } from '$frontend/stores/ui/settings-modal.svelte';
	import { restoreFlutterRun } from '$frontend/stores/features/flutter-run.svelte';
	import { mobileDevState, setMobileDevProjectTarget } from '$frontend/stores/features/mobile-dev.svelte';
	import type { MobileDevInspection, MobileFlutterProjectScan, MobileFvmState } from '$shared/types/mobile-dev';

	interface Props {
		isOpen: boolean;
		onClose: () => void;
	}

	let { isOpen = $bindable(), onClose }: Props = $props();
	let inspection = $state<MobileDevInspection | null>(null);
	let fvmState = $state<MobileFvmState | null>(null);
	let projectScan = $state<MobileFlutterProjectScan | null>(null);
	let runArguments = $state('');
	let selectedMakeTarget = $state('');
	let selectedAvd = $state('');
	let emulatorStatus = $state({ running: false, ready: false });
	let emulatorStatusKnown = $state(false);
	let emulatorStatusCheckFailed = $state(false);
	let isLoading = $state(false);
	let isLoadingFvm = $state(false);
	let fvmError = $state('');
	let isScanningProject = $state(false);
	let isLaunching = $state(false);
	let isStoppingEmulator = $state(false);
	let error = $state('');
	let notice = $state('');
	let request = 0;
	let emulatorStatusRequest = 0;
	let launchRequest = 0;
	const emulatorReadyTimeoutMs = 120_000;
	const emulatorPollIntervalMs = 2_000;
	const missingTools = $derived(
		inspection
			? [
					...(!inspection.flutter.installed && !fvmState?.versions.some((version) => version.isSetup)
						? ['Flutter SDK']
						: []),
					...(!inspection.java.installed ? ['Java / JDK'] : []),
					...(!inspection.androidSdk.installed || !inspection.adb.installed || !inspection.emulator.installed
						? ['Android SDK tools']
						: [])
				]
			: []
	);
	const flutterSummary = $derived(
		fvmState?.installed
			? fvmState.globalVersion
				? 'FVM default ' + fvmState.globalVersion
				: 'FVM · ' + fvmState.versions.length + ' cached SDKs'
			: inspection?.flutter.installed
				? 'Flutter ' + (inspection.flutter.version ?? 'detected')
				: 'Flutter SDK not detected'
	);

	function manageTools(): void {
		onClose();
		openSettingsModal('mobile-dev');
	}

	async function refresh(): Promise<void> {
		const currentRequest = ++request;
		isLoading = true;
		error = '';
		notice = '';
		try {
			const result = await ws.http('mobile-dev:inspect', {});
			if (currentRequest !== request) return;
			inspection = result;
			mobileDevState.emulatorRunning = result.devices.some((device) => device.emulator && device.status === 'device');
			if (!result.emulator.avds.includes(selectedAvd)) {
				selectedAvd = result.emulator.avds[0] ?? '';
				emulatorStatusKnown = false;
				emulatorStatusCheckFailed = false;
			}
			setMobileDevProjectTarget(
				mobileDevState.projectTarget.projectId,
				mobileDevState.projectTarget.folderPath,
				selectedAvd
			);

			void refreshEmulatorStatus(selectedAvd);
		} catch (cause) {
			if (currentRequest === request) error = cause instanceof Error ? cause.message : String(cause);
		} finally {
			if (currentRequest === request) isLoading = false;
		}
	}

	async function refreshEmulatorStatus(avdName = selectedAvd): Promise<{ running: boolean; ready: boolean } | null> {
		const currentRequest = ++emulatorStatusRequest;
		if (!avdName) {
			emulatorStatus = { running: false, ready: false };
			emulatorStatusKnown = true;
			emulatorStatusCheckFailed = false;
			mobileDevState.emulatorReady = false;
			return emulatorStatus;
		}
		emulatorStatusCheckFailed = false;
		try {
			const status = await ws.http('mobile-dev:emulator-status', { avdName });
			if (currentRequest === emulatorStatusRequest && avdName === selectedAvd) {
				emulatorStatus = status;
				emulatorStatusKnown = true;
				emulatorStatusCheckFailed = false;
				mobileDevState.emulatorReady = status.ready;
				if (status.running) mobileDevState.emulatorRunning = true;
				else void refreshAnyEmulatorStatus();
				return status;
			}
			return null;
		} catch {
			if (currentRequest === emulatorStatusRequest) {
				emulatorStatusKnown = false;
				emulatorStatusCheckFailed = true;
				mobileDevState.emulatorReady = false;
			}
			return null;
		}
	}

	async function refreshAnyEmulatorStatus(): Promise<void> {
		try {
			const status = await ws.http('mobile-dev:emulator-running', {});
			mobileDevState.emulatorRunning = status.running;
		} catch {
			// Keep the last known activity state if the mobile probe is unavailable.
		}
	}

	const selectAvd = (avdName: string): void => {
		selectedAvd = avdName;
		emulatorStatusKnown = false;
		emulatorStatusCheckFailed = false;
		setMobileDevProjectTarget(
			mobileDevState.projectTarget.projectId,
			mobileDevState.projectTarget.folderPath,
			avdName,
			runArguments,
			selectedMakeTarget
		);
		void refreshEmulatorStatus(avdName);
	};

	async function refreshFvm(): Promise<void> {
		isLoadingFvm = true;
		fvmError = '';
		try {
			const result = await ws.http('mobile-dev:fvm-state', {});
			fvmState = result;
		} catch (cause) {
			fvmError = cause instanceof Error ? cause.message : String(cause);
		} finally {
			isLoadingFvm = false;
		}
	}

	async function launch(): Promise<void> {
		if (!selectedAvd || isLaunching) return;
		const avdName = selectedAvd;
		const currentLaunch = ++launchRequest;
		isLaunching = true;
		error = '';
		notice = '';
		try {
			await ws.http('mobile-dev:launch', { avdName });
			notice = `Starting ${avdName}…`;
			const deadline = Date.now() + emulatorReadyTimeoutMs;
			let ready = false;
			while (isOpen && currentLaunch === launchRequest && Date.now() < deadline) {
				const status = await ws.http('mobile-dev:emulator-status', { avdName });
				if (currentLaunch !== launchRequest) return;
				emulatorStatus = status;
				emulatorStatusKnown = true;
				emulatorStatusCheckFailed = false;
				mobileDevState.emulatorReady = status.ready;
				if (status.running) mobileDevState.emulatorRunning = true;
				if (status.ready) {
					ready = true;
					break;
				}
				await new Promise<void>((resolve) => window.setTimeout(resolve, emulatorPollIntervalMs));
			}
			if (!isOpen || currentLaunch !== launchRequest) return;
			if (ready) {
				void refresh();
				const readyNotice = `${avdName} is ready`;
				notice = readyNotice;
				window.setTimeout(() => {
					if (notice === readyNotice) notice = '';
				}, 4_000);
			} else {
				notice = '';
				error = `${avdName} did not become ready. Check the emulator window.`;
			}
		} catch (cause) {
			error = cause instanceof Error ? cause.message : String(cause);
		} finally {
			isLaunching = false;
		}
	}

	function showStoppedNotice(avdName: string): void {
		const stoppedNotice = `${avdName} stopped`;
		error = '';
		notice = stoppedNotice;
		window.setTimeout(() => {
			if (notice === stoppedNotice) notice = '';
		}, 4_000);
	}

	async function stopEmulator(): Promise<void> {
		if (!selectedAvd || !emulatorStatus.running || isStoppingEmulator) return;
		const avdName = selectedAvd;
		launchRequest += 1;
		isStoppingEmulator = true;
		error = '';
		notice = `Stopping ${avdName}…`;
		try {
			await ws.http('mobile-dev:emulator-stop', { avdName });
			const deadline = Date.now() + 15_000;
			let running = true;
			while (isOpen && Date.now() < deadline) {
				const status = await refreshEmulatorStatus(avdName);
				if (status && !status.running) {
					running = false;
					break;
				}
				await new Promise<void>((resolve) => window.setTimeout(resolve, 500));
			}
			if (!isOpen) return;
			if (running) {
				notice = '';
				error = `${avdName} did not stop. Check the emulator window.`;
			} else {
				showStoppedNotice(avdName);
			}
		} catch (cause) {
			const status = await refreshEmulatorStatus(avdName);
			if (status && !status.running) showStoppedNotice(avdName);
			else {
				error = cause instanceof Error ? cause.message : String(cause);
				notice = '';
			}
		} finally {
			isStoppingEmulator = false;
		}
	}

	function handleOpen(): void {
		void refresh();
		void refreshFvm();
		void restoreFlutterRun().catch(() => {});
		const savedTarget = mobileDevState.projectTarget;
		selectedAvd = savedTarget.avdName;
		runArguments = savedTarget.runArguments;
		selectedMakeTarget = savedTarget.makeTarget;
	}

	function showRunDock(): void {
		mobileDevState.flutterRunDockOpen = true;
		onClose();
	}

	$effect(() => {
		const avdName = selectedAvd;
		if (!isOpen || !avdName) return;
		let cancelled = false;
		let timer: ReturnType<typeof setTimeout>;
		const poll = async () => {
			if (!isLaunching && !isStoppingEmulator) await refreshEmulatorStatus(avdName);
			if (!cancelled) timer = setTimeout(poll, 3_000);
		};
		void poll();
		return () => {
			cancelled = true;
			clearTimeout(timer);
		};
	});

	onMount(() =>
		ws.on('stack:install-finished', (event) => {
			if (
				event.status === 'success' &&
				['mobile-android-cli', 'mobile-android-sdk', 'mobile-java', 'mobile-fvm'].includes(event.tool)
			) {
				void refresh();
				void refreshFvm();
			}
		})
	);
</script>

<Modal
	bind:isOpen
	{onClose}
	onOpened={handleOpen}
	bare
	mobileFullscreen
	ariaLabelledBy="mobile-dev-title"
	className="flex flex-col w-full max-w-2xl h-[82dvh] max-h-[54.667rem] bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-2xl overflow-hidden shadow-[0_25px_50px_-12px_rgba(0,0,0,0.25)] dark:shadow-[0_25px_50px_-12px_rgba(0,0,0,0.5)]"
>
	{#snippet children()}
		<header class="flex items-center justify-between gap-3 px-4 py-3 shrink-0 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900">
			<div class="flex items-center gap-2.5 min-w-0">
				<Icon name="lucide:smartphone" class="w-4 h-4 shrink-0 text-violet-600 dark:text-violet-400" />
				<div class="min-w-0">
					<h2 id="mobile-dev-title" class="text-sm font-bold text-slate-900 dark:text-slate-100">Mobile Dev</h2>
					<p class="text-xs text-slate-500 dark:text-slate-400">Run Flutter projects on Android</p>
				</div>
			</div>
			<div class="flex items-center gap-1">
				<RefreshButton
					isLoading={isLoading || isLoadingFvm}
					label="Refresh mobile development status"
					onRefresh={async () => { await Promise.all([refresh(), refreshFvm(), restoreFlutterRun().catch(() => {})]); }}
				/>
				<button
					type="button"
					class="flex items-center justify-center w-9 h-9 rounded-lg text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500"
					onclick={onClose}
					title="Close"
					aria-label="Close"
				>
					<Icon name="lucide:x" class="w-5 h-5" />
				</button>
			</div>
		</header>

		<div class="flex-1 min-h-0 overflow-y-auto px-4 py-4 sm:px-6 sm:py-5 space-y-6">
			{#if error}
				<p class="rounded-lg border border-rose-200 dark:border-rose-900/70 bg-rose-50 dark:bg-rose-950/40 px-3 py-2.5 text-sm text-rose-700 dark:text-rose-300" role="alert">
					{error}
				</p>
			{:else if notice}
				<p class="rounded-lg border border-emerald-200 dark:border-emerald-900/70 bg-emerald-50 dark:bg-emerald-950/40 px-3 py-2.5 text-sm text-emerald-700 dark:text-emerald-300" role="status">
					{notice}
				</p>
			{/if}

			<section aria-labelledby="mobile-dev-toolchain-heading" class="space-y-2 rounded-xl border border-slate-200 dark:border-slate-700/50 bg-white dark:bg-slate-800/50 p-4">
				<div class="flex flex-wrap items-start justify-between gap-x-3 gap-y-1">
					<div class="min-w-0">
						<h3 id="mobile-dev-toolchain-heading" class="text-sm font-semibold text-slate-900 dark:text-slate-100">Toolchain</h3>
						{#if inspection}
							<p class="mt-1 text-xs leading-5 text-slate-600 dark:text-slate-300">{flutterSummary} · Java {inspection.java.version ?? (inspection.java.installed ? 'detected' : 'missing')} · Android SDK {inspection.androidSdk.installed ? 'detected' : 'missing'}</p>
						{:else if isLoading}
							<p class="mt-1 text-xs leading-5 text-slate-500 dark:text-slate-400" role="status">Checking installed tools…</p>
						{/if}
					</div>
					<Button size="sm" variant="outline" onclick={manageTools}>Manage tools</Button>
				</div>
				{#if missingTools.length}
					<div class="flex items-start gap-2 rounded-lg border border-amber-200 dark:border-amber-900/70 bg-amber-50 dark:bg-amber-950/30 px-3 py-2 text-xs leading-5 text-amber-900 dark:text-amber-200" role="status">
						<Icon name="lucide:triangle-alert" class="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
						<p>Configure {missingTools.join(', ')} in Settings → Mobile Development.</p>
					</div>
				{/if}
				{#if fvmError}<p class="text-xs text-rose-600 dark:text-rose-400" role="alert">{fvmError}</p>{/if}
			</section>

			<section aria-labelledby="mobile-dev-emulator-heading" class="space-y-3 rounded-xl border border-slate-200 dark:border-slate-700/50 bg-white dark:bg-slate-800/50 p-4">
				<div class="flex items-center justify-between gap-3">
					<h3 id="mobile-dev-emulator-heading" class="text-sm font-semibold text-slate-900 dark:text-slate-100">Android Emulator</h3>
					{#if inspection}
						<span class="text-xs text-slate-500 dark:text-slate-400">{inspection.emulator.avds.length} AVD{inspection.emulator.avds.length === 1 ? '' : 's'} available</span>
					{/if}
				</div>
				<div class="flex flex-col sm:flex-row gap-2">
					<label class="sr-only" for="mobile-dev-avd">Select AVD</label>
					<select
						id="mobile-dev-avd"
						class="min-w-0 flex-1 h-10 px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-sm text-slate-800 dark:text-slate-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500 disabled:opacity-60"
						bind:value={selectedAvd}
						disabled={!inspection || inspection.emulator.avds.length === 0 || isLoading || isLaunching || isStoppingEmulator}
						onchange={(event) => selectAvd(event.currentTarget.value)}
					>
						{#if !inspection || inspection.emulator.avds.length === 0}
							<option value="">No AVDs found</option>
						{:else}
							{#each inspection.emulator.avds as avd (avd)}
								<option value={avd}>{avd}</option>
							{/each}
						{/if}
					</select>
					{#if isLaunching || isStoppingEmulator || (emulatorStatusKnown && emulatorStatus.running)}
						<button
							type="button"
							class="inline-flex items-center justify-center gap-2 h-10 px-3 rounded-lg border border-rose-300 dark:border-rose-900/70 bg-white dark:bg-slate-900 text-sm font-medium text-rose-700 dark:text-rose-300 hover:bg-rose-50 dark:hover:bg-rose-950/40 disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-500"
							onclick={() => void stopEmulator()}
							disabled={!emulatorStatus.running || isStoppingEmulator || isLoading}
						>
							{#if isStoppingEmulator || (isLaunching && !emulatorStatus.running)}<Icon name="lucide:loader-circle" class="w-4 h-4 animate-spin" />{:else}<Icon name="lucide:square" class="w-4 h-4" />{/if}
							{isStoppingEmulator ? 'Stopping…' : 'Stop Emulator'}
						</button>
					{:else if !emulatorStatusKnown}
						<button
							type="button"
							class="inline-flex items-center justify-center gap-2 h-10 px-3 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-sm font-medium text-slate-600 dark:text-slate-300 disabled:cursor-not-allowed disabled:opacity-60"
							onclick={() => void refreshEmulatorStatus()}
							disabled={isLoading}
						>
							{#if emulatorStatusCheckFailed}<Icon name="lucide:refresh-cw" class="w-4 h-4" />Retry status{:else}<Icon name="lucide:loader-circle" class="w-4 h-4 animate-spin" />Checking status…{/if}
						</button>
					{:else}
						<button
							type="button"
							class="inline-flex items-center justify-center gap-2 h-10 px-4 rounded-lg bg-violet-600 text-white text-sm font-medium hover:bg-violet-700 active:bg-violet-800 disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500 focus-visible:ring-offset-2 dark:focus-visible:ring-offset-slate-950"
							onclick={() => void launch()}
							disabled={!selectedAvd || isLoading || !inspection?.emulator.installed}
						>
							<Icon name="lucide:play" class="w-4 h-4" />
							Launch Emulator
						</button>
					{/if}
				</div>
				{#if inspection && inspection.emulator.avds.length === 0}
					<p class="mt-2 text-xs leading-5 text-slate-500 dark:text-slate-400">
						No virtual devices found. Create one in Settings → Mobile Development.
					</p>
				{/if}
				{#if inspection?.devices.length}
					<ul class="mt-3 divide-y divide-slate-200 dark:divide-slate-800 border-y border-slate-200 dark:border-slate-800">
						{#each inspection.devices as device (device.serial)}
							<li class="flex items-center justify-between gap-3 py-2 text-xs">
								<span class="min-w-0 truncate text-slate-700 dark:text-slate-300" title={device.model ?? device.serial}>
									{device.model ?? device.serial}
									{#if device.emulator}<span class="text-slate-400 dark:text-slate-500"> · emulator</span>{/if}
								</span>
								<span class={device.status === 'device' ? 'shrink-0 text-emerald-600 dark:text-emerald-400' : 'shrink-0 text-amber-600 dark:text-amber-400'}>{device.status}</span>
							</li>
						{/each}
					</ul>
				{/if}
			</section>

			<div class="space-y-4">
				<FlutterProjectPicker bind:projectScan bind:isScanningProject {selectedAvd}  onTargetChange={() => {
						runArguments = mobileDevState.projectTarget.runArguments;
						selectedMakeTarget = mobileDevState.projectTarget.makeTarget;
					}} />
				{#if projectScan?.isFlutterProject}
					<FlutterRunControls {inspection} {fvmState} {projectScan} {isScanningProject} {selectedAvd} emulatorReady={emulatorStatus.ready} bind:runArguments bind:selectedMakeTarget onShowRunDock={showRunDock} onManageTools={manageTools} />
					<FlutterCommands scope="project" {inspection} {fvmState} {projectScan} {isScanningProject} onOpenOther={manageTools} />
				{/if}
			</div>

		</div>
	{/snippet}
</Modal>
