<script lang="ts">
	import { onDestroy } from 'svelte';
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import { cleanTerminalOutput, processAnsiCodes } from '$frontend/utils/terminal-formatter';
	import ws from '$frontend/utils/ws';
	import { appendMobileDevOutput } from '$frontend/utils/mobile-dev-output';
	import type { MobileDevInspection, MobileFlutterRunOutput, MobileLogcatStatus } from '$shared/types/mobile-dev';

	interface Props {
		isActive: boolean;
	}

	let { isActive }: Props = $props();

	let devices = $state<MobileDevInspection['devices']>([]);
	let outputElement = $state<HTMLPreElement | null>(null);
	let adbAvailable = $state(false);
	let selectedDeviceSerial = $state('');
	let isLoadingDevices = $state(false);
	let isStarting = $state(false);
	let sessionId = $state<string | null>(null);
	let sessionStatus = $state<MobileLogcatStatus | null>(null);
	let exitCode = $state<number | null>(null);
	let output = $state<string[]>([]);
	let outputChunks = $state<MobileFlutterRunOutput[]>([]);
	let outputTruncated = $state(false);
	let error = $state('');
	let followOutput = $state(true);
	let pollRequest = 0;
	let deviceRequest = 0;
	let destroyed = false;
	let wasActive = false;

	const availableDevices = $derived(devices.filter((device) => device.status === 'device'));
	const formattedOutput = $derived(processAnsiCodes(cleanTerminalOutput(output.join(''))));
	const statusLabel = $derived.by(() => {
		if (error) return 'Error';
		if (isStarting) return 'Connecting…';
		if (sessionStatus === 'running') return 'Live';
		if (sessionStatus === 'stopping') return 'Stopping';
		if (sessionStatus === 'stopped') return 'Stopped';
		if (sessionStatus === 'failed') return `Failed${exitCode !== null ? ` (${exitCode})` : ''}`;
		return 'Ready';
	});
	const emptyMessage = $derived.by(() => {
		if (sessionStatus === 'running') return 'Waiting for device output…';
		if (sessionStatus === 'stopped') return 'Logcat stopped.';
		return 'Choose an authorized Android device and start Logcat.';
	});

	$effect(() => {
		const active = isActive;
		output.length;
		const element = outputElement;
		if (!active) {
			wasActive = false;
			return;
		}
		if (!wasActive) followOutput = true;
		wasActive = true;
		if (element && followOutput) element.scrollTop = element.scrollHeight;
	});

	function updateOutputFollow(): void {
		if (!outputElement) return;
		const distanceFromBottom = outputElement.scrollHeight - outputElement.scrollTop - outputElement.clientHeight;
		followOutput = distanceFromBottom < 48;
	}

	async function refreshDevices(): Promise<void> {
		const request = ++deviceRequest;
		isLoadingDevices = true;
		error = '';
		try {
			const inspection = await ws.http('mobile-dev:inspect', {});
			if (destroyed || request !== deviceRequest) return;
			devices = inspection.devices;
			adbAvailable = inspection.adb.installed;
			const ready = inspection.devices.filter((device) => device.status === 'device');
			if (!ready.some((device) => device.serial === selectedDeviceSerial)) {
				selectedDeviceSerial = ready.find((device) => device.emulator)?.serial ?? ready[0]?.serial ?? '';
			}
		} catch (cause) {
			if (!destroyed && request === deviceRequest) error = cause instanceof Error ? cause.message : String(cause);
		} finally {
			if (!destroyed && request === deviceRequest) isLoadingDevices = false;
		}
	}

	async function pollLogcat(id: string): Promise<void> {
		const request = ++pollRequest;
		let cursor = 0;
		while (request === pollRequest) {
			try {
				const snapshot = await ws.http('mobile-dev:logcat-status', { sessionId: id, after: cursor });
				if (request !== pollRequest) return;
				sessionStatus = snapshot.status;
				exitCode = snapshot.exitCode;
				outputTruncated ||= snapshot.truncated;
				outputChunks = appendMobileDevOutput(outputChunks, snapshot.output);
				output = outputChunks.map((chunk) => chunk.data);
				cursor = snapshot.nextSequence;
				if (snapshot.status === 'stopped' || snapshot.status === 'failed') return;
			} catch (cause) {
				if (request !== pollRequest) return;
				error = cause instanceof Error ? cause.message : String(cause);
				return;
			}
			await new Promise<void>((resolve) => window.setTimeout(resolve, 500));
		}
	}

	async function startLogcat(): Promise<void> {
		if (!selectedDeviceSerial || !availableDevices.some((device) => device.serial === selectedDeviceSerial) || isStarting)
			return;
		isStarting = true;
		error = '';
		output = [];
		outputChunks = [];
		outputTruncated = false;
		exitCode = null;
		sessionStatus = null;
		try {
			const result = await ws.http('mobile-dev:logcat-start', { deviceSerial: selectedDeviceSerial });
			if (destroyed) {
				void ws.http('mobile-dev:logcat-stop', { sessionId: result.sessionId }).catch(() => {});
				return;
			}
			sessionId = result.sessionId;
			sessionStatus = 'running';
			void pollLogcat(result.sessionId);
		} catch (cause) {
			sessionStatus = 'failed';
			error = cause instanceof Error ? cause.message : String(cause);
		} finally {
			if (!destroyed) isStarting = false;
		}
	}

	async function stopLogcat(): Promise<void> {
		if (!sessionId || sessionStatus !== 'running') return;
		sessionStatus = 'stopping';
		try {
			await ws.http('mobile-dev:logcat-stop', { sessionId });
		} catch (cause) {
			error = cause instanceof Error ? cause.message : String(cause);
		}
	}

	function clearLogcatOutput(): void {
		outputChunks = [];
		output = [];
		outputTruncated = false;
	}

	$effect(() => {
		if (isActive) void refreshDevices();
	});
	onDestroy(() => {
		destroyed = true;
		pollRequest++;
		const runningSession = sessionId;
		if (runningSession && (sessionStatus === 'running' || sessionStatus === 'stopping')) {
			void ws.http('mobile-dev:logcat-stop', { sessionId: runningSession }).catch(() => {});
		}
	});
</script>

<div class="flex min-h-0 flex-1 flex-col">
	<div class="flex shrink-0 flex-wrap items-center gap-2 border-b border-slate-200 bg-slate-50 px-3 py-2 dark:border-slate-800 dark:bg-slate-900">
		<label class="sr-only" for="flutter-logcat-device">Android device</label>
		<select
			id="flutter-logcat-device"
			class="h-9 min-w-0 flex-1 rounded-lg border border-slate-300 bg-white px-2.5 text-xs text-slate-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-200"
			bind:value={selectedDeviceSerial}
			disabled={isLoadingDevices || sessionStatus === 'running' || sessionStatus === 'stopping'}
		>
			<option value="">Select an Android device</option>
			{#each devices as device (device.serial)}
				<option value={device.serial} disabled={device.status !== 'device'}>
					{device.model ?? device.serial} · {device.emulator ? 'Emulator' : 'Physical device'}{device.status !== 'device' ? ` · ${device.status}` : ''}
				</option>
			{/each}
		</select>
		<button
			type="button"
			class="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-slate-300 text-slate-600 hover:bg-slate-100 disabled:opacity-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500"
			onclick={() => void refreshDevices()}
			disabled={isLoadingDevices || sessionStatus === 'running' || sessionStatus === 'stopping'}
			aria-label="Refresh Android devices"
			title="Refresh devices"
		>
			<Icon name="lucide:refresh-cw" class={`h-4 w-4 ${isLoadingDevices ? 'animate-spin' : ''}`} />
		</button>
		{#if sessionStatus === 'running' || sessionStatus === 'stopping'}
			<button
				type="button"
				class="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-lg border border-rose-300 px-3 text-xs font-medium text-rose-700 hover:bg-rose-50 disabled:opacity-50 dark:border-rose-900/70 dark:text-rose-300 dark:hover:bg-rose-950/30"
				onclick={() => void stopLogcat()}
				disabled={sessionStatus === 'stopping'}
			>
				{#if sessionStatus === 'stopping'}<Icon name="lucide:loader-circle" class="h-3.5 w-3.5 animate-spin" />{:else}<Icon name="lucide:square" class="h-3.5 w-3.5" />{/if}
				Stop
			</button>
		{:else}
			<button
				type="button"
				class="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-lg bg-violet-600 px-3 text-xs font-medium text-white hover:bg-violet-700 disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500"
				onclick={() => void startLogcat()}
				disabled={!selectedDeviceSerial || !adbAvailable || isLoadingDevices || isStarting}
			>
				{#if isStarting}<Icon name="lucide:loader-circle" class="h-3.5 w-3.5 animate-spin" />{:else}<Icon name="lucide:play" class="h-3.5 w-3.5" />{/if}
				Start Logcat
			</button>
		{/if}
		<button
			type="button"
			class="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-lg border border-slate-300 px-2.5 text-xs font-medium text-slate-600 hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-40 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500"
			onclick={clearLogcatOutput}
			disabled={output.length === 0}
			aria-label="Clear Logcat output"
		>
			<Icon name="lucide:eraser" class="h-3.5 w-3.5" />
			Clear
		</button>
	</div>
	{#if error}
		<p class="shrink-0 border-b border-rose-200 bg-rose-50 px-3 py-1.5 text-xs text-rose-700 dark:border-rose-900/50 dark:bg-rose-950/30 dark:text-rose-300" role="alert">{error}</p>
	{:else if devices.length === 0 && !isLoadingDevices}
		<p class="shrink-0 border-b border-slate-200 px-3 py-1.5 text-xs text-slate-500 dark:border-slate-800 dark:text-slate-400">No Android devices connected. Start an emulator or connect a device with USB debugging.</p>
	{:else if availableDevices.length === 0 && !isLoadingDevices}
		<p class="shrink-0 border-b border-amber-200 bg-amber-50 px-3 py-1.5 text-xs text-amber-800 dark:border-amber-900/50 dark:bg-amber-950/30 dark:text-amber-300">Authorize the connected device on Android, then refresh the device list.</p>
	{/if}
	{#if outputTruncated}
		<p class="shrink-0 border-b border-amber-200 bg-amber-50 px-3 py-1.5 text-xs text-amber-800 dark:border-amber-900/50 dark:bg-amber-950/30 dark:text-amber-300">Earlier output was truncated by the Logcat buffer.</p>
	{/if}
	{#if output.length > 0}
		<pre bind:this={outputElement} onscroll={updateOutputFollow} class="min-h-0 flex-1 overflow-auto whitespace-pre-wrap break-words bg-slate-950 px-4 py-3 font-mono text-xs leading-5 text-slate-200" aria-live="polite">{@html formattedOutput}</pre>
	{:else}
		<div class="flex min-h-0 flex-1 items-center justify-center bg-slate-950 px-4 text-sm text-slate-400" role="status">
			{emptyMessage}
		</div>
	{/if}
</div>
