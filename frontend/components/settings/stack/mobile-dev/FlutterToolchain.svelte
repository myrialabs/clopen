<script lang="ts">
	import { onMount } from 'svelte';
	import { cubicOut } from 'svelte/easing';
	import { scale } from 'svelte/transition';
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import Dialog from '$frontend/components/common/overlay/Dialog.svelte';
	import EnvironmentPathRow from './EnvironmentPathRow.svelte';
	import ToolInstallCard from '$frontend/components/settings/stack/ToolInstallCard.svelte';
	import ws from '$frontend/utils/ws';
	import { anchoredPopover } from '$frontend/utils/anchored-popover';
	import { logicallyContains, portal } from '$frontend/utils/portal';
	import type {
		MobileDevInspection,
		MobileFvmState,
		MobileDevEnvironmentStatus,
		MobileDevEnvironmentTarget
	} from '$shared/types/mobile-dev';
	interface Props {
		inspection: MobileDevInspection | null;
		fvmState: MobileFvmState | null;
		isLoadingFvm: boolean;
		fvmLoadError: string;
		isActive: boolean;
		onRefreshFvm: () => Promise<void>;
	}
	const { inspection, fvmState, isLoadingFvm, fvmLoadError, isActive, onRefreshFvm: refreshFvm }: Props = $props();
	let fvmPathStatus = $state<MobileDevEnvironmentStatus | null>(null);
	let flutterPathStatus = $state<MobileDevEnvironmentStatus | null>(null);
	let flutterVersionToInstall = $state('stable');
	let fvmReleaseMenuOpen = $state(false);
	let fvmReleaseFocusAfterSelection = false;
	let fvmReleasePickerRoot = $state<HTMLDivElement | null>(null);
	let fvmReleaseInput = $state<HTMLInputElement | null>(null);
	let selectedGlobalVersion = $state('');
	let installedFlutterCardExpanded = $state(true);
	let removeFlutterVersionConfirmOpen = $state(false);
	let cancelInstallConfirmOpen = $state(false);
	let isRemovingFvmVersion = $state(false);
	let isSwitchingFvmVersion = $state(false);
	let fvmError = $state('');
	let fvmInstallSessionId = $state<string | null>(null);
	let fvmInstallStatus = $state<'idle' | 'running' | 'success' | 'failed' | 'cancelled'>('idle');
	let fvmInstallLines = $state<string[]>([]);

	let isLoadingEnvironment = $state(false);
	let isAddingEnvironment = $state<MobileDevEnvironmentTarget | null>(null);
	let environmentError = $state('');
	let environmentErrorTarget = $state<MobileDevEnvironmentTarget | null>(null);
	const fvmReleaseOptions = $derived.by(() => {
		const releases = fvmState?.availableVersions ?? [];
		const query = flutterVersionToInstall.trim().toLowerCase();
		if (!query) return releases;
		return releases.filter((release) =>
			`${release.version} ${release.channel} ${release.releaseDate ?? ''}`.toLowerCase().includes(query)
		);
	});
	const selectedInstalledFlutterVersion = $derived(
		fvmState?.versions.find((version) => version.name === selectedGlobalVersion) ?? null
	);
	const selectedFlutterVersionInstalled = $derived(
		fvmState?.versions.some((version) => version.name === flutterVersionToInstall.trim()) ?? false
	);
	const closeFvmReleasePicker = (): void => {
		fvmReleaseMenuOpen = false;
	};
	const onFvmReleasePointerDown = (event: PointerEvent): void => {
		if (!fvmReleaseMenuOpen || !fvmReleasePickerRoot) return;
		if (!logicallyContains(fvmReleasePickerRoot, event.target as Node | null)) closeFvmReleasePicker();
	};
	const selectFvmRelease = (version: string): void => {
		flutterVersionToInstall = version;
		closeFvmReleasePicker();
		if (document.activeElement !== fvmReleaseInput) {
			fvmReleaseFocusAfterSelection = true;
			fvmReleaseInput?.focus();
		}
	};
	async function installFlutterVersion(): Promise<void> {
		const version = flutterVersionToInstall.trim();
		if (!version || !fvmState?.installed || fvmInstallStatus === 'running' || isRemovingFvmVersion) return;
		fvmReleaseMenuOpen = false;
		fvmError = '';
		fvmInstallLines = [];
		fvmInstallStatus = 'running';
		fvmInstallSessionId = null;
		try {
			const result = await ws.http('stack:install-start', {
				tool: 'mobile-flutter-version',
				flutterVersion: version
			});
			fvmInstallSessionId = result.sessionId;
		} catch (cause) {
			fvmInstallStatus = 'failed';
			fvmError = cause instanceof Error ? cause.message : String(cause);
		}
	}

	function requestCancelFlutterVersionInstall(): void {
		if (!fvmInstallSessionId) return;
		cancelInstallConfirmOpen = true;
	}

	async function cancelFlutterVersionInstall(): Promise<void> {
		if (!fvmInstallSessionId) return;
		try {
			await ws.http('stack:install-cancel', { sessionId: fvmInstallSessionId });
		} catch {
			// The finish event reports the final state.
		}
	}

	function dismissFlutterVersionInstall(): void {
		fvmInstallStatus = 'idle';
		fvmInstallSessionId = null;
		fvmInstallLines = [];
		fvmError = '';
	}

	async function uninstallInstalledFlutterVersion(): Promise<void> {
		const version = selectedInstalledFlutterVersion?.name;
		if (!version || isRemovingFvmVersion || isLoadingFvm || version === fvmState?.globalVersion) return;
		isRemovingFvmVersion = true;
		fvmError = '';
		try {
			await ws.http('mobile-dev:fvm-remove', { version });
			await refreshFvm();
		} catch (cause) {
			fvmError = cause instanceof Error ? cause.message : String(cause);
		} finally {
			isRemovingFvmVersion = false;
		}
	}

	async function switchGlobalFlutterVersion(): Promise<void> {
		if (!selectedGlobalVersion || isSwitchingFvmVersion || isRemovingFvmVersion) return;
		isSwitchingFvmVersion = true;
		fvmError = '';
		try {
			await ws.http('mobile-dev:fvm-global', { version: selectedGlobalVersion });
			await refreshFvm();
		} catch (cause) {
			fvmError = cause instanceof Error ? cause.message : String(cause);
		} finally {
			isSwitchingFvmVersion = false;
		}
	}

	async function refreshEnvironment(): Promise<void> {
		isLoadingEnvironment = true;
		environmentError = '';
		try {
			[fvmPathStatus, flutterPathStatus] = await Promise.all([
				ws.http('mobile-dev:environment-status', { target: 'fvm' }),
				ws.http('mobile-dev:environment-status', { target: 'flutter' })
			]);
		} catch (cause) {
			environmentError = cause instanceof Error ? cause.message : String(cause);
			environmentErrorTarget = 'all';
		} finally {
			isLoadingEnvironment = false;
		}
	}
	async function addEnvironmentToPath(target: 'fvm' | 'flutter'): Promise<void> {
		const status = target === 'fvm' ? fvmPathStatus : flutterPathStatus;
		if (isAddingEnvironment || status?.configured || !status?.canConfigure) return;
		isAddingEnvironment = target;
		environmentError = '';
		try {
			const updated = await ws.http('mobile-dev:add-to-path', { target });
			if (target === 'fvm') fvmPathStatus = updated;
			else flutterPathStatus = updated;
		} catch (cause) {
			environmentError = cause instanceof Error ? cause.message : String(cause);
			environmentErrorTarget = target;
		} finally {
			isAddingEnvironment = null;
		}
	}
	$effect(() => {
		if (!isActive) closeFvmReleasePicker();
	});
	$effect(() => {
		if (isActive && fvmState) void refreshEnvironment();
	});
	$effect(() => {
		if (!fvmState || fvmState.versions.some((version) => version.name === selectedGlobalVersion)) return;
		selectedGlobalVersion = fvmState.globalVersion ?? fvmState.versions[0]?.name ?? '';
	});
	onMount(() => {
		const offStarted = ws.on('stack:install-started', (event) => {
			if (event.tool !== 'mobile-flutter-version') return;
			fvmInstallSessionId = event.sessionId;
			fvmInstallStatus = 'running';
			fvmInstallLines = [];
		});
		const offStream = ws.on('stack:install-stream', (event) => {
			if (event.sessionId === fvmInstallSessionId) fvmInstallLines = [...fvmInstallLines.slice(-119), event.line];
		});
		const offFinished = ws.on('stack:install-finished', (event) => {
			if (event.tool !== 'mobile-flutter-version' || event.sessionId !== fvmInstallSessionId) return;
			fvmInstallStatus = event.status;
			if (event.status === 'success') {
				selectedGlobalVersion = flutterVersionToInstall.trim();
				installedFlutterCardExpanded = true;
				flutterVersionToInstall = 'stable';
				void refreshFvm();
			}
		});
		return () => {
			offStarted();
			offStream();
			offFinished();
		};
	});
</script>

<svelte:window onpointerdown={onFvmReleasePointerDown} />

<div class="space-y-4">
	{#if fvmState?.installed}
		<section aria-labelledby="mobile-dev-flutter-versions-heading" class="rounded-xl border border-slate-200 dark:border-slate-700/50 bg-white dark:bg-slate-800/50 p-4 space-y-3">
			<div class="flex flex-col gap-1">
				<div class="flex items-center justify-between gap-3">
					<h4 id="mobile-dev-flutter-versions-heading" class="text-sm font-semibold text-slate-900 dark:text-slate-100">Flutter versions</h4>
					<span class="text-xs text-emerald-700 dark:text-emerald-400">FVM detected</span>
				</div>
				<p class="text-xs text-slate-500 dark:text-slate-400">
					Default: {fvmState.globalVersion ?? 'not set'}
					{#if fvmState.cachePath}
						· Cache: <span class="font-mono">{fvmState.cachePath}</span>
					{/if}
				</p>
				{#if inspection?.flutter.installed}
					<div class="space-y-1 text-xs text-slate-500 dark:text-slate-400">
						<p>Flutter SDK on PATH · {inspection.flutter.version ?? 'version unknown'}</p>
						<p class="truncate font-mono" title={inspection.flutter.path ?? ''}>Location: {inspection.flutter.path ?? 'Unknown'}</p>
					</div>
				{/if}
			</div>
			{#if fvmState.versions.length > 0}
				<div class="flex flex-col sm:flex-row gap-2">
					<label class="sr-only" for="fvm-global-version">Installed Flutter versions</label>
					<select
						id="fvm-global-version"
						class="min-w-0 flex-1 h-10 px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-sm text-slate-800 dark:text-slate-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500"
						bind:value={selectedGlobalVersion}
						disabled={isRemovingFvmVersion}
					>
						{#each fvmState.versions as version (version.name)}
							<option value={version.name}>{version.name}{version.dartVersion ? ` · Dart ${version.dartVersion}` : ''}</option>
						{/each}
					</select>
					<button
						type="button"
						class="h-10 px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-medium text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500"
						onclick={() => void switchGlobalFlutterVersion()}
						disabled={!selectedGlobalVersion || selectedGlobalVersion === fvmState.globalVersion || isSwitchingFvmVersion || isRemovingFvmVersion}
					>
						{isSwitchingFvmVersion ? 'Switching…' : 'Set default'}
					</button>
				</div>
				<p class="text-xs text-slate-500 dark:text-slate-400">Install a release before making it the default. Search below or enter a version.</p>
			{:else}
				<p class="text-xs text-slate-500 dark:text-slate-400">No Flutter versions installed yet.</p>
			{/if}
			{#if selectedInstalledFlutterVersion}
				<div class="rounded-xl border border-slate-200 dark:border-slate-700/50 bg-white dark:bg-slate-800/50 overflow-hidden">
					<button
						type="button"
						class="w-full flex items-center justify-between gap-3 px-4 py-3 text-left transition-colors hover:bg-slate-50 dark:hover:bg-slate-800/80"
						aria-expanded={installedFlutterCardExpanded}
						onclick={() => (installedFlutterCardExpanded = !installedFlutterCardExpanded)}
					>
						<div class="min-w-0">
							<h5 class="text-sm font-semibold text-slate-900 dark:text-slate-100 truncate">Flutter SDK</h5>
							<p class="text-xs text-slate-500 dark:text-slate-400 truncate">{selectedInstalledFlutterVersion.name}{selectedInstalledFlutterVersion.dartVersion ? ` · Dart ${selectedInstalledFlutterVersion.dartVersion}` : ''}</p>
						</div>
						<div class="flex items-center gap-2 shrink-0">
							<span class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium bg-green-100 dark:bg-green-900/30 text-green-700 dark:text-green-400">
								<span class="w-1.5 h-1.5 rounded-full bg-green-500"></span>
								Installed
							</span>
							<Icon name="lucide:chevron-down" class="w-4 h-4 text-slate-400 transition-transform {installedFlutterCardExpanded ? 'rotate-180' : ''}" />
						</div>
					</button>
					{#if installedFlutterCardExpanded}
						<div class="px-4 py-4 space-y-3 border-t border-slate-200 dark:border-slate-700/50">
							<div class="flex items-center gap-2 text-sm text-slate-600 dark:text-slate-300">
								<Icon name="lucide:tag" class="w-4 h-4 shrink-0 text-slate-400" />
								<span>Version: <span class="font-mono font-medium text-slate-900 dark:text-slate-100">{selectedInstalledFlutterVersion.flutterVersion}</span></span>
							</div>
							<div class="flex items-start gap-2 text-xs text-slate-500 dark:text-slate-400">
								<Icon name="lucide:folder" class="w-3.5 h-3.5 mt-0.5 shrink-0" />
								<span class="min-w-0 font-mono break-all" title={selectedInstalledFlutterVersion.directory}>{selectedInstalledFlutterVersion.directory}</span>
							</div>
							<div class="flex flex-wrap items-center gap-2">
								<button
									type="button"
									class="inline-flex items-center gap-2 h-9 px-3 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-sm text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500"
									onclick={() => void refreshFvm()}
									disabled={isLoadingFvm || isRemovingFvmVersion}
									aria-label="Refresh installed Flutter versions"
								>
									<Icon name="lucide:refresh-cw" class={`w-4 h-4 ${isLoadingFvm ? 'animate-spin' : ''}`} />
									Refresh
								</button>
								<button
									type="button"
									class="inline-flex items-center gap-2 h-9 px-3 rounded-lg border border-rose-300 dark:border-rose-900/70 bg-white dark:bg-slate-900 text-sm text-rose-700 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/30 disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-500"
									onclick={() => (removeFlutterVersionConfirmOpen = true)}
									disabled={isLoadingFvm || isRemovingFvmVersion || selectedInstalledFlutterVersion.name === fvmState.globalVersion}
									aria-label="Uninstall selected Flutter version"
									title={selectedInstalledFlutterVersion.name === fvmState.globalVersion ? 'Set another version as default before uninstalling this one' : 'Uninstall this Flutter SDK'}
								>
									{#if isRemovingFvmVersion}
										<Icon name="lucide:loader" class="w-4 h-4 animate-spin" />
										Uninstalling…
									{:else}
										<Icon name="lucide:trash-2" class="w-4 h-4" />
										Uninstall
									{/if}
								</button>
							</div>
							{#if selectedInstalledFlutterVersion.name === fvmState.globalVersion}
								<p class="text-xs text-slate-500 dark:text-slate-400">Set another Flutter version as default before uninstalling this one.</p>
							{/if}
						</div>
					{/if}
				</div>
			{/if}
			<div class="flex flex-col sm:flex-row gap-2">
				<label class="sr-only" for="fvm-install-version">Flutter version to install</label>
				<div bind:this={fvmReleasePickerRoot} class="relative min-w-0 flex-1">
					<input
						id="fvm-install-version"
						bind:this={fvmReleaseInput}
						class="w-full h-10 px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-sm text-slate-800 dark:text-slate-200 placeholder:text-slate-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500"
						bind:value={flutterVersionToInstall}
						placeholder="Search releases or enter a version"
						role="combobox"
						aria-autocomplete="list"
						aria-haspopup="listbox"
						aria-controls={fvmReleaseMenuOpen ? 'fvm-release-options' : undefined}
						aria-expanded={fvmReleaseMenuOpen}
						onfocus={() => {
							if (fvmReleaseFocusAfterSelection) {
								fvmReleaseFocusAfterSelection = false;
								return;
							}
							if (fvmInstallStatus !== 'running') fvmReleaseMenuOpen = true;
						}}
						onclick={() => {
							if (fvmInstallStatus !== 'running') fvmReleaseMenuOpen = true;
						}}
						oninput={() => {
							if (fvmInstallStatus !== 'running') fvmReleaseMenuOpen = true;
						}}
						disabled={fvmInstallStatus === 'running' || isRemovingFvmVersion}
					/>
					{#if fvmReleaseMenuOpen}
						<div
							use:portal
							use:anchoredPopover={{ anchor: fvmReleaseInput, onClose: closeFvmReleasePicker, maxHeight: 320, gap: 6, side: 'below' }}
							style="position: fixed; z-index: 9999;"
							class="w-80 max-w-[calc(100vw-1rem)] overflow-hidden rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 shadow-xl"
							transition:scale={{ duration: 130, easing: cubicOut, start: 0.97, opacity: 0 }}
						>
							<div id="fvm-release-options" class="max-h-[21.333rem] overflow-y-auto py-1" role="listbox" aria-label="Available Flutter releases">
								{#if fvmReleaseOptions.length === 0}
									<p class="px-3 py-3 text-xs text-slate-500 dark:text-slate-400">No releases match. Enter a version above to install it.</p>
								{:else}
									{#each fvmReleaseOptions as release (`${release.channel}:${release.version}`)}
										<button
											type="button"
											role="option"
											aria-selected={flutterVersionToInstall === release.version}
											data-popover-item
											onpointerdown={(event) => event.preventDefault()}
											onclick={() => selectFvmRelease(release.version)}
											class="block w-full px-3 py-2 text-left hover:bg-slate-100 dark:hover:bg-slate-700 focus-visible:outline-none focus-visible:bg-slate-100 dark:focus-visible:bg-slate-700"
										>
											<span class="block text-sm font-medium text-slate-800 dark:text-slate-200">{release.version}</span>
											<span class="mt-0.5 block text-xs text-slate-500 dark:text-slate-400">{release.channel}{release.releaseDate ? ` · ${release.releaseDate.slice(0, 10)}` : ''}</span>
										</button>
									{/each}
								{/if}
							</div>
						</div>
					{/if}
				</div>
				<button
					type="button"
					class="inline-flex items-center justify-center gap-2 h-10 px-3 py-2 rounded-lg bg-violet-600 text-white text-xs font-medium hover:bg-violet-700 disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500"
					onclick={() => void installFlutterVersion()}
					disabled={!flutterVersionToInstall.trim() || selectedFlutterVersionInstalled || fvmInstallStatus === 'running' || isRemovingFvmVersion}
					title={selectedFlutterVersionInstalled ? 'This Flutter version is already installed.' : undefined}
				>
					{#if fvmInstallStatus === 'running'}
						<Icon name="lucide:loader" class="w-3.5 h-3.5 animate-spin" />
					{/if}
					{fvmInstallStatus === 'running' ? 'Installing…' : selectedFlutterVersionInstalled ? 'Installed' : 'Install version'}
				</button>
				{#if fvmInstallStatus === 'running'}
					<button
						type="button"
						class="inline-flex items-center justify-center gap-2 h-10 px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-600 text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-700 text-xs font-medium transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
						onclick={requestCancelFlutterVersionInstall}
						disabled={!fvmInstallSessionId}
					>
						<Icon name="lucide:x" class="w-3.5 h-3.5" />
						Cancel
					</button>
				{/if}
			</div>
			{#if fvmInstallStatus !== 'idle'}
				<div class="rounded-lg border border-slate-200 dark:border-slate-800 overflow-hidden">
					<div class="flex items-center justify-between gap-2 px-3 py-2 bg-slate-100 dark:bg-slate-900 text-xs">
						<div class="flex items-center gap-2 text-slate-600 dark:text-slate-300">
							{#if fvmInstallStatus === 'running'}
								<Icon name="lucide:loader" class="w-3.5 h-3.5 animate-spin text-violet-500" />
								<span>Installing...</span>
							{:else if fvmInstallStatus === 'success'}
								<Icon name="lucide:circle-check" class="w-3.5 h-3.5 text-green-500" />
								<span class="text-green-600 dark:text-green-400">Installed</span>
							{:else if fvmInstallStatus === 'cancelled'}
								<Icon name="lucide:circle-slash" class="w-3.5 h-3.5 text-amber-500" />
								<span class="text-amber-600 dark:text-amber-400">Cancelled</span>
							{:else}
								<Icon name="lucide:circle-x" class="w-3.5 h-3.5 text-rose-500" />
								<span class="text-rose-600 dark:text-rose-400">Install failed</span>
							{/if}
						</div>
						{#if fvmInstallStatus !== 'running'}
							<button
								type="button"
								class="text-2xs text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200 transition-colors"
								onclick={dismissFlutterVersionInstall}
							>
								Dismiss
							</button>
						{/if}
					</div>
					<pre class="max-h-40 overflow-auto whitespace-pre-wrap break-words bg-slate-950 px-3 py-2 text-xs leading-5 text-slate-200">{fvmInstallLines.join('\n')}</pre>
				</div>
			{/if}
			{#if fvmError}
				<p class="text-xs text-rose-600 dark:text-rose-400" role="alert">{fvmError || fvmLoadError}</p>
			{/if}
			<p class="text-xs leading-5 text-slate-500 dark:text-slate-400">The global version does not override a project's <code class="font-mono">.fvmrc</code>. Set Android Studio's Flutter SDK path to FVM's default link.</p>
		</section>
	{:else if fvmState}
		<div class="rounded-xl border border-slate-200 dark:border-slate-700/50 bg-white dark:bg-slate-800/50 p-4 space-y-3">
			{#if inspection?.flutter.installed}
				<div class="space-y-1 text-xs text-slate-500 dark:text-slate-400">
					<p>Flutter SDK on PATH · {inspection.flutter.version ?? 'version unknown'}</p>
					<p class="truncate font-mono" title={inspection.flutter.path ?? ''}>Location: {inspection.flutter.path ?? 'Unknown'}</p>
				</div>
			{/if}
			<ToolInstallCard tool="mobile-fvm" title="FVM" description="Optional version manager for multiple Flutter SDKs" />
		</div>
	{:else if isLoadingFvm}
		<div class="h-14 rounded-xl bg-slate-200/70 dark:bg-slate-800/70 animate-pulse" aria-label="Checking FVM"></div>
	{:else if fvmError || fvmLoadError}
		<p class="text-xs text-rose-600 dark:text-rose-400" role="alert">{fvmError || fvmLoadError}</p>
	{/if}
<section aria-labelledby="mobile-dev-flutter-path-heading" class="rounded-xl border border-slate-200 dark:border-slate-700/50 bg-white dark:bg-slate-800/50 p-4 space-y-3">
	<div>
		<h4 id="mobile-dev-flutter-path-heading" class="text-sm font-semibold text-slate-900 dark:text-slate-100">Flutter PATH</h4>
		<p class="mt-1 text-xs leading-5 text-slate-500 dark:text-slate-400">FVM and standalone Flutter use separate PATH entries. Add each one independently.</p>
	</div>
	{#if fvmState?.installed}
		<EnvironmentPathRow
			label="FVM"
			path={fvmState.path}
			buttonLabel={fvmPathStatus?.configured ? 'Already in PATH' : 'Add FVM to PATH'}
			configured={Boolean(fvmPathStatus?.configured)}
			busy={isAddingEnvironment === 'fvm'}
			disabled={isLoadingEnvironment || isAddingEnvironment !== null || !fvmPathStatus?.supported || !fvmPathStatus.canConfigure || fvmPathStatus.configured}
			onAdd={() => void addEnvironmentToPath('fvm')}
		/>
	{/if}
	{#if inspection?.flutter.installed}
		<EnvironmentPathRow
			label="Standalone Flutter SDK"
			path={inspection.flutter.path}
			buttonLabel={flutterPathStatus?.configured ? 'Already in PATH' : 'Add Flutter to PATH'}
			configured={Boolean(flutterPathStatus?.configured)}
			busy={isAddingEnvironment === 'flutter'}
			disabled={isLoadingEnvironment || isAddingEnvironment !== null || !flutterPathStatus?.supported || !flutterPathStatus.canConfigure || flutterPathStatus.configured}
			onAdd={() => void addEnvironmentToPath('flutter')}
		/>
	{/if}
	{#if isLoadingFvm && !fvmState}
		<p class="text-xs text-slate-500 dark:text-slate-400" role="status">Checking Flutter tools…</p>
	{:else if !fvmState?.installed && !inspection?.flutter.installed}
		<p class="text-xs text-slate-500 dark:text-slate-400">No FVM or standalone Flutter SDK detected.</p>
	{/if}
	{#if environmentErrorTarget === 'all' || environmentErrorTarget === 'fvm' || environmentErrorTarget === 'flutter'}
		<p class="text-xs text-rose-600 dark:text-rose-400" role="alert">{environmentError}</p>
	{/if}
</section>
</div>
<Dialog
	bind:isOpen={removeFlutterVersionConfirmOpen}
	onClose={() => (removeFlutterVersionConfirmOpen = false)}
	type="warning"
	title="Uninstall Flutter SDK?"
	message={selectedInstalledFlutterVersion
		? `Remove Flutter ${selectedInstalledFlutterVersion.name} from the FVM cache? Projects using this version will need another SDK.`
		: 'Remove this Flutter SDK from the FVM cache?'}
	confirmText="Uninstall"
	cancelText="Cancel"
	onConfirm={() => void uninstallInstalledFlutterVersion()}
/>

<Dialog
	bind:isOpen={cancelInstallConfirmOpen}
	onClose={() => (cancelInstallConfirmOpen = false)}
	type="warning"
	title="Cancel install?"
	message="This will terminate the running install process. Partial changes from the installer may remain on disk."
	confirmText="Cancel Install"
	cancelText="Keep Running"
	onConfirm={() => void cancelFlutterVersionInstall()}
/>
