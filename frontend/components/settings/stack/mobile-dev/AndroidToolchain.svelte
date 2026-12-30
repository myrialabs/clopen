<script lang="ts">
	import { onMount, untrack } from 'svelte';
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import EnvironmentPathRow from './EnvironmentPathRow.svelte';
	import ToolInstallCard from '$frontend/components/settings/stack/ToolInstallCard.svelte';
	import ws from '$frontend/utils/ws';
	import {
		ANDROID_AVD_API_OPTIONS,
		ANDROID_AVD_DEVICE_OPTIONS,
		DEFAULT_ANDROID_AVD,
		getAndroidAvdLabel,
		getAndroidAvdName,
		type AndroidAvdSelection,
		type MobileDevInspection,
		type MobileDevEnvironmentStatus
	} from '$shared/types/mobile-dev';
	interface Props {
		inspection: MobileDevInspection | null;
		isLoading: boolean;
		isActive: boolean;
		selectedAvd: string;
		selectAvd: (name: string) => void;
		onRefresh: () => Promise<void>;
	}
	const { inspection, isLoading, isActive, selectedAvd, selectAvd, onRefresh }: Props = $props();
	let androidEnvironmentStatus = $state<MobileDevEnvironmentStatus | null>(null);
	let selectedAndroidApiLevel = $state<AndroidAvdSelection['apiLevel']>(DEFAULT_ANDROID_AVD.apiLevel);
	let selectedAndroidDeviceId = $state<AndroidAvdSelection['deviceId']>(DEFAULT_ANDROID_AVD.deviceId);
	let isInstallingAndroidAvd = $state(false);
	let androidAvdDownloadSize = $state<{
		apiLevel: AndroidAvdSelection['apiLevel'];
		abi: 'arm64-v8a' | 'x86_64';
		bytes: number;
	} | null>(null);
	let isLoadingAndroidAvdSize = $state(false);
	let androidAvdSizeError = $state('');
	let androidAvdSizeRequest = 0;
	let androidLicensesAccepted = $state(false);

	let isLoadingEnvironment = $state(false);
	let isAddingEnvironment = $state<string | null>(null);
	let environmentAddedTarget = $state<string | null>(null);
	let environmentError = $state('');
	let environmentErrorTarget = $state<string | null>(null);
	const canInstallAndroidSdk = $derived(Boolean(androidLicensesAccepted && inspection?.androidCli.installed));
	const canCreateAndroidAvd = $derived(Boolean(inspection?.androidCli.installed && inspection?.emulator.installed));
	const canInstallAndroidAvd = $derived(
		Boolean(
			androidLicensesAccepted && canCreateAndroidAvd && androidAvdDownloadSize?.apiLevel === selectedAndroidApiLevel
		)
	);
	const selectedAndroidAvd = $derived({ apiLevel: selectedAndroidApiLevel, deviceId: selectedAndroidDeviceId });
	const selectedAndroidAvdName = $derived(getAndroidAvdName(selectedAndroidAvd));
	const selectedAndroidAvdLabel = $derived(getAndroidAvdLabel(selectedAndroidAvd));
	const selectedAndroidAvdMatches = $derived(
		inspection?.emulator.avdProfiles.filter(
			(profile) => profile.deviceId === selectedAndroidDeviceId && profile.apiLevel === selectedAndroidApiLevel
		) ?? []
	);
	const selectedAndroidAvdInstalled = $derived(selectedAndroidAvdMatches.length > 0);
	const selectedAndroidAvdRunSelected = $derived(
		selectedAndroidAvdMatches.some((profile) => profile.name === selectedAvd)
	);
	const formatAndroidDownloadSize = (bytes: number): string => {
		const gibibytes = bytes / 1024 ** 3;
		if (gibibytes >= 1) return `${gibibytes.toFixed(1)} GiB`;
		return `${Math.round(bytes / 1024 ** 2)} MiB`;
	};

	const refreshAndroidAvdDownloadSize = async (
		apiLevel: AndroidAvdSelection['apiLevel'] = selectedAndroidApiLevel
	): Promise<void> => {
		const currentRequest = ++androidAvdSizeRequest;
		androidAvdDownloadSize = null;
		androidAvdSizeError = '';
		if (!canCreateAndroidAvd) {
			isLoadingAndroidAvdSize = false;
			return;
		}
		isLoadingAndroidAvdSize = true;
		try {
			const result = await ws.http('mobile-dev:avd-download-size', { apiLevel });
			if (currentRequest !== androidAvdSizeRequest) return;
			androidAvdDownloadSize = { apiLevel, abi: result.abi, bytes: result.downloadSizeBytes };
		} catch {
			if (currentRequest === androidAvdSizeRequest)
				androidAvdSizeError = 'Could not read the image size. Check your connection and try again.';
		} finally {
			if (currentRequest === androidAvdSizeRequest) isLoadingAndroidAvdSize = false;
		}
	};

	const syncAndroidAvdProfile = (avdName: string): void => {
		const profile = inspection?.emulator.avdProfiles.find((entry) => entry.name === avdName);
		if (!profile || profile.deviceId === null || profile.apiLevel === null) return;
		const device = ANDROID_AVD_DEVICE_OPTIONS.find((option) => option.deviceId === profile.deviceId);
		const version = ANDROID_AVD_API_OPTIONS.find((option) => option.apiLevel === profile.apiLevel);
		if (!device || !version) return;
		selectedAndroidDeviceId = device.deviceId;
		selectedAndroidApiLevel = version.apiLevel;
	};
	const androidSdkReady = $derived(
		Boolean(
			inspection?.androidSdk.installed &&
			inspection.adb.installed &&
			inspection.emulator.installed &&
			inspection.androidCli.installed &&
			inspection.androidSdk.platforms.some((name) => name === 'android-37' || name.startsWith('android-37.')) &&
			inspection.androidSdk.buildTools.includes('36.0.0')
		)
	);
	function normalizeEnvironmentPath(path: string): string {
		const normalized = path.replace(/\\/g, '/').replace(/\/+$/, '');
		return /^[A-Za-z]:/.test(normalized) ? normalized.toLowerCase() : normalized || '/';
	}
	function environmentPathDirectory(path: string): string {
		const normalized = path.replace(/\\/g, '/');
		const separator = normalized.lastIndexOf('/');
		return separator < 0 ? normalized : separator === 0 ? '/' : normalized.slice(0, separator);
	}
	function hasMissingEnvironmentPath(path: string, missingEntries: string[]): boolean {
		const expected = normalizeEnvironmentPath(path);
		return missingEntries.some(
			(entry) => entry.startsWith('PATH: ') && normalizeEnvironmentPath(entry.slice('PATH: '.length)) === expected
		);
	}
	function isEnvironmentPathWithin(path: string, root: string): boolean {
		const normalizedPath = normalizeEnvironmentPath(path);
		const normalizedRoot = normalizeEnvironmentPath(root);
		const rootPrefix = normalizedRoot.endsWith('/') ? normalizedRoot : `${normalizedRoot}/`;
		return normalizedPath === normalizedRoot || normalizedPath.startsWith(rootPrefix);
	}
	const androidEnvironmentPath = $derived.by(() => {
		const candidates = [
			{ label: 'Android SDK', path: inspection?.androidSdk.path ?? null },
			{ label: 'Android Command-line Tools', path: inspection?.androidCli.path ?? null },
			{ label: 'Android Platform Tools', path: inspection?.adb.path ?? null },
			{ label: 'Android Emulator', path: inspection?.emulator.path ?? null }
		];
		return candidates.find((entry) => entry.path) ?? null;
	});
	const javaEnvironmentPath = $derived(androidEnvironmentStatus?.javaPath ?? inspection?.java.path ?? null);
	const androidEnvironmentPathConfigured = $derived.by(() => {
		const status = androidEnvironmentStatus;
		if (!status) return false;
		const sdkPath = inspection?.androidSdk.path ?? null;
		const toolDirectories = [inspection?.androidCli.path, inspection?.adb.path, inspection?.emulator.path]
			.filter((path): path is string => typeof path === 'string' && path.length > 0)
			.map(environmentPathDirectory)
			.map(normalizeEnvironmentPath);
		const hasMissingAndroidPath = status.missingEntries.some((entry) => {
			if (!entry.startsWith('PATH: ')) return false;
			const path = entry.slice('PATH: '.length);
			return (
				(sdkPath !== null && isEnvironmentPathWithin(path, sdkPath)) ||
				toolDirectories.includes(normalizeEnvironmentPath(path))
			);
		});
		return !status.missingEntries.includes('ANDROID_HOME') && !hasMissingAndroidPath;
	});
	const javaEnvironmentPathConfigured = $derived.by(() => {
		const status = androidEnvironmentStatus;
		const javaPath = javaEnvironmentPath;
		if (!status) return false;
		if (status.javaFromSystem) return true;
		return Boolean(javaPath && !hasMissingEnvironmentPath(environmentPathDirectory(javaPath), status.missingEntries));
	});
	const javaEnvironmentHomeMissing = $derived(androidEnvironmentStatus?.missingEntries.includes('JAVA_HOME') ?? false);

	async function refreshEnvironment(): Promise<void> {
		isLoadingEnvironment = true;
		environmentError = '';
		try {
			androidEnvironmentStatus = await ws.http('mobile-dev:environment-status', { target: 'android' });
		} catch (cause) {
			environmentError = cause instanceof Error ? cause.message : String(cause);
			environmentErrorTarget = 'android';
		} finally {
			isLoadingEnvironment = false;
		}
	}
	async function addEnvironmentToPath(target: 'android'): Promise<void> {
		if (isAddingEnvironment || androidEnvironmentStatus?.configured || !androidEnvironmentStatus?.canConfigure) return;
		isAddingEnvironment = target;
		environmentError = '';
		try {
			androidEnvironmentStatus = await ws.http('mobile-dev:add-to-path', { target });
			environmentAddedTarget = androidEnvironmentStatus.configured ? target : null;
		} catch (cause) {
			environmentError = cause instanceof Error ? cause.message : String(cause);
			environmentErrorTarget = target;
		} finally {
			isAddingEnvironment = null;
		}
	}
	$effect(() => {
		const current = inspection;
		const name = selectedAvd;
		if (current) untrack(() => syncAndroidAvdProfile(name));
	});
	$effect(() => {
		if (isActive) void refreshAndroidAvdDownloadSize(selectedAndroidApiLevel);
	});
	$effect(() => {
		if (isActive && inspection) void refreshEnvironment();
	});
	onMount(() => {
		const offStarted = ws.on('stack:install-started', (event) => {
			if (event.tool === 'mobile-android-avd') isInstallingAndroidAvd = true;
		});
		const offFinished = ws.on('stack:install-finished', (event) => {
			if (event.tool !== 'mobile-android-avd') return;
			isInstallingAndroidAvd = false;
			if (event.status === 'success') {
				const name = getAndroidAvdName(selectedAndroidAvd);
				void onRefresh().then(() => selectAvd(name));
			}
		});
		return () => {
			offStarted();
			offFinished();
		};
	});
</script>

<div class="space-y-4">
	<div>
		<h3 id="mobile-dev-sdk-heading" class="text-sm font-semibold text-slate-900 dark:text-slate-100">Android toolchain</h3>
		<p class="mt-1 text-xs leading-5 text-slate-500 dark:text-slate-400">Install missing tools here. The Android SDK stays in its current folder.</p>
	</div>
{#if inspection}
	<section aria-label="Android SDK status" class="rounded-xl border border-slate-200 dark:border-slate-700/50 bg-white dark:bg-slate-800/50 p-4 space-y-2 text-xs">
		<div class="flex items-center justify-between gap-3">
			<span class="font-medium text-slate-800 dark:text-slate-200">Android SDK</span>
			<span class={androidSdkReady ? 'text-emerald-700 dark:text-emerald-400' : 'text-amber-700 dark:text-amber-400'}>{androidSdkReady ? 'Ready' : 'Missing components'}</span>
		</div>
		<p class="truncate font-mono text-xs text-slate-500 dark:text-slate-400" title={inspection.androidSdk.path ?? ''}>{inspection.androidSdk.path ?? 'SDK not found'}</p>
		<p class="text-slate-500 dark:text-slate-400">Platforms: {inspection.androidSdk.platforms.join(', ') || 'none'} · Build Tools: {inspection.androidSdk.buildTools.join(', ') || 'none'}</p>
		<div class="flex flex-wrap gap-x-4 gap-y-1 text-slate-500 dark:text-slate-400">
			<span>Android Studio: {inspection.androidStudio.installed ? 'Detected' : 'Not found'}</span>
			<span>Command-line Tools: {inspection.androidCli.installed ? 'Available' : 'Not found'}</span>
		</div>
	</section>
{:else if isLoading}
    <div class="h-16 rounded-xl bg-slate-200/70 dark:bg-slate-800/70 animate-pulse" aria-label="Checking Android SDK"></div>
{/if}<div class="space-y-2.5">
	<ToolInstallCard tool="mobile-java" title="Java / JDK 17" description="JDK 17" />
	{#if inspection && !inspection.java.installed}
		<p class="text-xs leading-5 text-slate-500 dark:text-slate-400">A Java launcher in PATH does not necessarily include a JDK. Install a JDK or configure an existing one to build Android apps.</p>
	{/if}
	{#if !androidSdkReady}
		{#if inspection?.androidCli.installed}
			<label class="flex items-start gap-2.5 rounded-lg border border-amber-200 dark:border-amber-900/70 bg-amber-50 dark:bg-amber-950/30 p-3 text-xs leading-5 text-amber-900 dark:text-amber-200">
				<input class="mt-0.5 accent-amber-600" type="checkbox" bind:checked={androidLicensesAccepted} />
				<span>I accept the <a class="font-semibold underline underline-offset-2" href="https://developer.android.com/studio/terms" target="_blank" rel="noopener noreferrer">Android SDK License</a>. Required before installing SDK packages.</span>
			</label>
			<ToolInstallCard
				tool="mobile-android-sdk"
				title="Install missing SDK packages"
				description="Uses the available SDK package manager."
				installAllowed={canInstallAndroidSdk}
				acceptLicenses={androidLicensesAccepted}
			/>
		{:else}
			<ToolInstallCard tool="mobile-android-cli" title="Android Command-line Tools" description="Manage Android SDK packages." />
		{/if}
	{/if}
	{#if inspection}
		<section aria-labelledby="mobile-dev-avd-install-heading" class="rounded-xl border border-slate-200 dark:border-slate-700/50 bg-white dark:bg-slate-800/50 p-4 space-y-3">
			<div>
				<h4 id="mobile-dev-avd-install-heading" class="text-sm font-semibold text-slate-900 dark:text-slate-100">Virtual devices</h4>
				<p class="mt-1 text-xs leading-5 text-slate-500 dark:text-slate-400">Choose a device and Android version. Check the system image size before creating an AVD.</p>
			</div>
			{#if inspection.emulator.avds.length > 0}
				<div class="space-y-1.5">
					<label class="text-xs font-medium text-slate-700 dark:text-slate-300" for="mobile-dev-existing-avd">Existing AVD</label>
					<select
						id="mobile-dev-existing-avd"
						class="block w-full h-10 px-3 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-sm text-slate-800 dark:text-slate-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500 disabled:opacity-60"
						value={selectedAvd}
						disabled={isInstallingAndroidAvd || isLoading}
						onchange={(event) => selectAvd(event.currentTarget.value)}
					>
						{#each inspection.emulator.avds as avd (avd)}
							<option value={avd}>{avd}</option>
						{/each}
					</select>
				</div>
			{/if}
			{#if canCreateAndroidAvd}
				<div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
					<label class="min-w-0 text-xs font-medium text-slate-700 dark:text-slate-300">
						Device profile
						<select
							class="mt-1 block w-full h-10 px-3 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-sm text-slate-800 dark:text-slate-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500 disabled:opacity-60"
							bind:value={selectedAndroidDeviceId}
							disabled={isInstallingAndroidAvd || isLoading}
						>
							{#each ANDROID_AVD_DEVICE_OPTIONS as device (device.deviceId)}
								<option value={device.deviceId}>{device.label}</option>
							{/each}
						</select>
					</label>
					<label class="min-w-0 text-xs font-medium text-slate-700 dark:text-slate-300">
						Android version
						<select
							class="mt-1 block w-full h-10 px-3 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-sm text-slate-800 dark:text-slate-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500 disabled:opacity-60"
							bind:value={selectedAndroidApiLevel}
							disabled={isInstallingAndroidAvd || isLoading}
							onchange={(event) => {
								const apiLevel = Number(event.currentTarget.value) as AndroidAvdSelection['apiLevel'];
								void refreshAndroidAvdDownloadSize(apiLevel);
							}}
						>
							{#each ANDROID_AVD_API_OPTIONS as version (version.apiLevel)}
								<option value={version.apiLevel}>{version.label}</option>
							{/each}
						</select>
					</label>
				</div>
				{#if isLoadingAndroidAvdSize}
					<p class="text-xs text-slate-500 dark:text-slate-400" role="status">Checking system image size…</p>
				{:else if androidAvdDownloadSize?.apiLevel === selectedAndroidApiLevel}
					<p class="text-xs text-slate-600 dark:text-slate-300" role="status">
						Download size: <span class="font-semibold">{formatAndroidDownloadSize(androidAvdDownloadSize.bytes)}</span> ({androidAvdDownloadSize.abi}). SDK Manager skips the download if the image is already current. Unpacked files use more disk space.
					</p>
				{:else}
					<div class="flex flex-wrap items-center gap-2">
						<p class="text-xs text-rose-600 dark:text-rose-400" role="alert">{androidAvdSizeError || 'Could not read the image size. Check your connection and try again.'}</p>
						<button type="button" class="text-xs font-medium text-violet-700 dark:text-violet-300 hover:underline underline-offset-2 disabled:opacity-50" onclick={() => void refreshAndroidAvdDownloadSize()} disabled={isLoadingAndroidAvdSize}>Check size again</button>
					</div>
				{/if}
				{#if selectedAndroidAvdInstalled}
					<p class="text-xs text-emerald-700 dark:text-emerald-400" role="status">
						{#if selectedAndroidAvdRunSelected}{selectedAndroidAvdLabel} is selected for Run.{:else}{selectedAndroidAvdLabel} is installed. Choose it from Existing AVD above.{/if}
					</p>
				{:else}
					{#if androidSdkReady}
						<label class="flex items-start gap-2.5 rounded-lg border border-amber-200 dark:border-amber-900/70 bg-amber-50 dark:bg-amber-950/30 p-3 text-xs leading-5 text-amber-900 dark:text-amber-200">
							<input class="mt-0.5 accent-amber-600" type="checkbox" bind:checked={androidLicensesAccepted} disabled={isInstallingAndroidAvd} />
							<span>I accept the <a class="font-semibold underline underline-offset-2" href="https://developer.android.com/studio/terms" target="_blank" rel="noopener noreferrer">Android SDK License</a>. Required before downloading the system image.</span>
						</label>
					{/if}
					{#key selectedAndroidAvdName}
						<ToolInstallCard
							tool="mobile-android-avd"
							title={selectedAndroidAvdLabel}
							description="Download system image and create AVD"
							installAllowed={canInstallAndroidAvd}
							acceptLicenses={androidLicensesAccepted}
							androidAvd={selectedAndroidAvd}
						/>
					{/key}
				{/if}
			{:else}
				<p class="text-xs leading-5 text-slate-500 dark:text-slate-400">
					{#if inspection.emulator.avds.length > 0}
						Existing AVDs are available above. Install Android Command-line Tools to create another.
					{:else}
						Install Android Command-line Tools and Android Emulator to create an AVD.
					{/if}
				</p>
			{/if}
		</section>
	{/if}
</div>
<section
	aria-labelledby="mobile-dev-environment-heading"
	class="rounded-xl border border-slate-200 dark:border-slate-700/50 bg-white dark:bg-slate-800/50 p-4 space-y-2.5"
	hidden={(!androidEnvironmentStatus?.canConfigure && environmentErrorTarget !== 'android' && environmentErrorTarget !== 'all')}
>
	<div>
		<h4 id="mobile-dev-environment-heading" class="text-sm font-semibold text-slate-900 dark:text-slate-100">Android and Java paths</h4>
		{#if androidEnvironmentStatus?.target}
			<p class="mt-1 text-xs text-slate-500 dark:text-slate-400">Target: <span class="font-mono">{androidEnvironmentStatus.target}</span></p>
		{:else if androidEnvironmentStatus && !androidEnvironmentStatus.supported}
			<p class="mt-1 text-xs text-slate-500 dark:text-slate-400">Automatic setup supports zsh, bash, sh, and Windows user environment.</p>
		{/if}
	</div>
	{#if androidEnvironmentPath || inspection?.java.path}
		<div class="space-y-2.5">
			{#if androidEnvironmentPath}
				<EnvironmentPathRow
					label={androidEnvironmentPath.label}
					path={androidEnvironmentPath.path}
					buttonLabel={androidEnvironmentPathConfigured || androidEnvironmentStatus?.configured ? 'Already in PATH' : 'Add to PATH'}
					configured={androidEnvironmentPathConfigured || Boolean(androidEnvironmentStatus?.configured)}
					busy={!androidEnvironmentPathConfigured && isAddingEnvironment === 'android'}
					disabled={isLoadingEnvironment || isAddingEnvironment !== null || !androidEnvironmentStatus?.supported || !androidEnvironmentStatus.canConfigure || androidEnvironmentPathConfigured || androidEnvironmentStatus.configured}
					onAdd={() => void addEnvironmentToPath('android')}
				/>
			{/if}
			{#if javaEnvironmentPath}
				<EnvironmentPathRow
					label="Java / JDK 17"
					path={javaEnvironmentPath}
					buttonLabel={androidEnvironmentStatus?.javaFromSystem ? 'Detected from system' : !javaEnvironmentPathConfigured ? 'Add to PATH' : javaEnvironmentHomeMissing ? 'Set JAVA_HOME' : 'Already in PATH'}
					configured={Boolean((javaEnvironmentPathConfigured && !javaEnvironmentHomeMissing) || androidEnvironmentStatus?.javaFromSystem || androidEnvironmentStatus?.configured)}
					busy={isAddingEnvironment === 'android'}
					disabled={isLoadingEnvironment || isAddingEnvironment !== null || !androidEnvironmentStatus?.supported || !androidEnvironmentStatus.canConfigure || (javaEnvironmentPathConfigured && !javaEnvironmentHomeMissing) || androidEnvironmentStatus.configured || androidEnvironmentStatus.javaFromSystem}
					onAdd={() => void addEnvironmentToPath('android')}
				/>
			{/if}
		</div>
	{/if}
	{#if environmentError && (environmentErrorTarget === 'android' || environmentErrorTarget === 'all')}
		<p class="text-xs text-rose-600 dark:text-rose-400" role="alert">{environmentError}</p>
	{:else if androidEnvironmentStatus?.configured}
		<p class="text-xs text-emerald-700 dark:text-emerald-400" role="status">
			{environmentAddedTarget === 'android'
				? 'Added missing paths for detected tools. Open a new terminal to load changes.'
				: 'Paths for detected tools are already configured.'}
		</p>
	{:else if androidEnvironmentStatus?.canConfigure && androidEnvironmentStatus.missingEntries.length > 0}
		<div class="space-y-1.5">
			<p class="text-xs font-medium text-slate-600 dark:text-slate-300">Missing environment entries</p>
			<ul class="space-y-1">
				{#each androidEnvironmentStatus.missingEntries as entry (entry)}
					<li class="flex min-w-0 items-start gap-2 text-xs">
						{#if entry.startsWith('PATH: ')}
							<span class="shrink-0 text-slate-500 dark:text-slate-400">PATH</span>
							<code class="min-w-0 break-all font-mono text-xs text-slate-700 dark:text-slate-300">{entry.slice('PATH: '.length)}</code>
						{:else}
							<span class="shrink-0 text-slate-500 dark:text-slate-400">Variable</span>
							<code class="min-w-0 break-all font-mono text-xs text-slate-700 dark:text-slate-300">{entry}</code>
						{/if}
					</li>
				{/each}
			</ul>
		</div>
	{:else if androidEnvironmentStatus && !androidEnvironmentStatus.canConfigure}
		<p class="text-xs text-slate-500 dark:text-slate-400">No installed mobile tools are ready to add.</p>
	{:else}
		<p class="text-xs text-slate-500 dark:text-slate-400" role="status">Checking installed tool paths…</p>
	{/if}
</section>
</div>
