<script lang="ts">
	import { onMount } from 'svelte';
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import { mobileDevState } from '$frontend/stores/features/mobile-dev.svelte';
	import { openMobileDevDialog } from '$frontend/stores/ui/quick-panels.svelte';
	import {
		flutterRunState,
		restoreFlutterRun,
		startFlutterCommand,
		stopFlutterCommand,
		sendFlutterInput
	} from '$frontend/stores/features/flutter-run.svelte';
	import { fitFloatingPanel } from '$frontend/utils/floating-panel';
	import { portal } from '$frontend/utils/portal';

	let dockElement: HTMLElement | null = $state(null);
	let dockPosition = $state<{ left: number; top: number } | null>(null);
	let drag = $state<{ pointerId: number; offsetX: number; offsetY: number } | null>(null);
	let sending = $state<'hot-reload' | 'hot-restart' | null>(null);
	const error = $derived(flutterRunState.error);
	const startingRun = $derived(flutterRunState.starting);
	const stopRequested = $derived(flutterRunState.stopping);
	let minimized = $state(false);
	const isRunActive = $derived(
		mobileDevState.flutterRunAction === 'run' && mobileDevState.flutterRunStatus === 'running'
	);
	const isRunStopping = $derived(
		mobileDevState.flutterRunAction === 'run' && mobileDevState.flutterRunStatus === 'stopping'
	);
	const runActionLabel = $derived(
		startingRun
			? 'Starting Flutter run'
			: stopRequested || isRunStopping
				? 'Stopping Flutter run'
				: isRunActive
					? 'Stop Flutter run'
					: 'Run Flutter'
	);
	const compactStatusLabel = $derived(
		startingRun ? 'Starting…' : isRunStopping ? 'Stopping…' : isRunActive ? 'Running' : 'Ready'
	);
	const tooltipClass = [
		'pointer-events-none absolute right-full top-1/2 z-50 mr-2 -translate-y-1/2 whitespace-nowrap',
		'rounded-md bg-slate-900 px-2 py-1.5 text-[11px] font-medium text-white opacity-0 shadow-lg',
		'transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100'
	].join(' ');
	const anotherCommandActive = $derived(
		mobileDevState.flutterRunAction !== null &&
			mobileDevState.flutterRunAction !== 'run' &&
			(mobileDevState.flutterRunStatus === 'running' || mobileDevState.flutterRunStatus === 'stopping')
	);
	const hasRunTarget = $derived(
		Boolean(
			mobileDevState.projectTarget.avdName &&
			(mobileDevState.projectTarget.projectId || mobileDevState.projectTarget.folderPath)
		)
	);
	const isVisible = $derived(mobileDevState.flutterRunDockOpen && !anotherCommandActive);

	function startDrag(event: PointerEvent): void {
		if (event.button !== 0 || !dockElement) return;
		const rect = dockElement.getBoundingClientRect();
		dockPosition = { left: rect.left, top: rect.top };
		drag = {
			pointerId: event.pointerId,
			offsetX: event.clientX - rect.left,
			offsetY: event.clientY - rect.top
		};
		(event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
		event.preventDefault();
	}

	function moveDock(event: PointerEvent): void {
		if (!drag || drag.pointerId !== event.pointerId || !dockElement) return;
		const maxLeft = Math.max(8, window.innerWidth - dockElement.offsetWidth - 8);
		const maxTop = Math.max(8, window.innerHeight - dockElement.offsetHeight - 8);
		dockPosition = {
			left: Math.min(maxLeft, Math.max(8, event.clientX - drag.offsetX)),
			top: Math.min(maxTop, Math.max(8, event.clientY - drag.offsetY))
		};
	}

	function endDrag(event: PointerEvent): void {
		if (!drag || drag.pointerId !== event.pointerId) return;
		const handle = event.currentTarget as HTMLElement;
		if (handle.hasPointerCapture(event.pointerId)) {
			handle.releasePointerCapture(event.pointerId);
		}
		drag = null;
	}

	async function startRun(): Promise<void> {
		if (startingRun || anotherCommandActive || isRunStopping) return;
		if (!hasRunTarget || !mobileDevState.emulatorReady) {
			flutterRunState.error = !hasRunTarget
				? 'Choose a project, folder, and emulator in Mobile Dev first.'
				: 'Start the selected emulator and wait until Android is ready.';
			mobileDevState.flutterRunDockOpen = false;
			openMobileDevDialog();
			return;
		}
		const target = mobileDevState.projectTarget;
		const project = target.projectId ? { projectId: target.projectId } : { path: target.folderPath };
		await startFlutterCommand('run', {
			...project,
			avdName: target.avdName,
			runArguments: target.runArguments,
			makeTarget: target.makeTarget || undefined
		});
	}

	async function send(input: 'hot-reload' | 'hot-restart'): Promise<void> {
		if (sending) return;
		sending = input;
		try {
			await sendFlutterInput(input);
		} finally {
			sending = null;
		}
	}

	onMount(() => {
		let mounted = true;
		async function restoreRunDock(): Promise<void> {
			for (let attempt = 0; mounted && attempt < 8; attempt++) {
				try {
					await restoreFlutterRun();
					return;
				} catch {
					if (attempt === 7) return;
					await new Promise<void>((resolve) => window.setTimeout(resolve, 250));
				}
			}
		}
		void restoreRunDock();
		return () => {
			mounted = false;
		};
	});
</script>

<aside
	use:portal
	use:fitFloatingPanel={{ getPosition: () => dockPosition, onPositionChange: (position) => (dockPosition = position) }}
	bind:this={dockElement}
	role="region"
	aria-label="Flutter run controls"
	hidden={!isVisible}
	class="fixed z-[130] top-3 right-3 md:top-16 md:right-4 flex w-[52px] flex-col items-center gap-1.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-1.5 shadow-xl shadow-slate-950/20"
	style={dockPosition ? `left:${dockPosition.left}px;top:${dockPosition.top}px;right:auto;` : undefined}
>
	<div
		class="group relative inline-flex h-9 w-9 cursor-grab touch-none items-center justify-center rounded-lg text-slate-500 select-none dark:text-slate-400 {drag ? 'cursor-grabbing' : ''}"
		onpointerdown={startDrag}
		onpointermove={moveDock}
		onpointerup={endDrag}
		onpointercancel={endDrag}
		aria-hidden="true"
	>
		<Icon name="lucide:grip-vertical" class="w-4 h-4" />
		<span class={tooltipClass} aria-hidden="true">Move Flutter dock</span>
	</div>
	{#if !minimized}
		<button
			type="button"
			class="group relative inline-flex w-9 h-9 shrink-0 items-center justify-center rounded-lg border border-rose-300 dark:border-rose-900/70 bg-white dark:bg-slate-900 text-xs font-medium text-rose-700 dark:text-rose-300 hover:bg-rose-50 dark:hover:bg-rose-950/40 disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-500"
			onclick={() => void (isRunActive ? stopFlutterCommand() : startRun())}
			disabled={startingRun || stopRequested || isRunStopping || anotherCommandActive}
			aria-label={runActionLabel}
		>
			{#if startingRun || stopRequested || isRunStopping}
				<Icon name="lucide:loader-circle" class="w-3.5 h-3.5 animate-spin" />
			{:else if isRunActive}
				<Icon name="lucide:square" class="w-3.5 h-3.5" />
			{:else}
				<Icon name="lucide:play" class="w-3.5 h-3.5" />
			{/if}
			<span class={tooltipClass} aria-hidden="true">{runActionLabel}</span>
		</button>
		<button
			type="button"
			class="group relative inline-flex w-9 h-9 shrink-0 items-center justify-center rounded-lg bg-violet-600 text-white text-xs font-medium hover:bg-violet-700 disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500"
			onclick={() => void send('hot-reload')}
			disabled={!isRunActive || sending !== null}
			aria-label="Hot reload"
		>
			{#if sending === 'hot-reload'}
				<Icon name="lucide:loader-circle" class="w-3.5 h-3.5 animate-spin" />
			{:else}
				<Icon name="lucide:refresh-cw" class="w-3.5 h-3.5" />
			{/if}
			<span class={tooltipClass} aria-hidden="true">Hot reload</span>
		</button>
		<button
			type="button"
			class="group relative inline-flex w-9 h-9 shrink-0 items-center justify-center rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-medium text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500"
			onclick={() => void send('hot-restart')}
			disabled={!isRunActive || sending !== null}
			aria-label="Hot restart"
		>
			{#if sending === 'hot-restart'}
				<Icon name="lucide:loader-circle" class="w-3.5 h-3.5 animate-spin" />
			{:else}
				<Icon name="lucide:rotate-cw" class="w-3.5 h-3.5" />
			{/if}
			<span class={tooltipClass} aria-hidden="true">Hot restart</span>
		</button>
	{/if}
	{#if minimized}
		<span class="group relative inline-flex h-9 w-9 items-center justify-center rounded-lg" role="status" aria-label={startingRun ? 'Starting Flutter' : isRunStopping ? 'Stopping Flutter' : isRunActive ? 'Flutter running' : 'Flutter ready'} aria-live="polite">
			<span
				class={`h-2.5 w-2.5 rounded-full ${isRunActive ? 'bg-emerald-500' : isRunStopping || startingRun ? 'bg-amber-500' : 'bg-slate-400'}`}
			></span>
			<span class={tooltipClass} aria-hidden="true">{compactStatusLabel}</span>
		</span>
	{/if}
	<button
		type="button"
		class="group relative inline-flex h-9 w-9 items-center justify-center rounded-lg text-slate-500 hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-40 dark:text-slate-400 dark:hover:bg-slate-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500"
		onclick={() => {
			mobileDevState.flutterRunOutputMode = 'run';
			mobileDevState.flutterRunOutputOpen = true;
		}}
		disabled={!mobileDevState.flutterRunSessionId}
		aria-label="Show Flutter run output"
		title="Show Flutter run output"
	>
		<Icon name="lucide:terminal" class="w-4 h-4" />
		<span class={tooltipClass} aria-hidden="true">Show run output</span>
	</button>
	<button
		type="button"
		class="group relative inline-flex h-9 w-9 items-center justify-center rounded-lg text-slate-500 hover:bg-slate-100 dark:text-slate-400 dark:hover:bg-slate-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500"
		onclick={() => {
			mobileDevState.flutterRunOutputMode = 'logcat';
			mobileDevState.flutterRunOutputOpen = true;
		}}
		aria-label="Open Logcat"
		title="Open Logcat"
	>
		<Icon name="lucide:scroll-text" class="w-4 h-4" />
		<span class={tooltipClass} aria-hidden="true">Open Logcat</span>
	</button>
	<button
		type="button"
		class="group relative inline-flex h-9 w-9 items-center justify-center rounded-lg text-slate-500 hover:bg-slate-100 dark:text-slate-400 dark:hover:bg-slate-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500"
		onclick={() => (minimized = !minimized)}
		title={minimized ? 'Expand run dock' : 'Minimize run dock'}
		aria-label={minimized ? 'Expand run dock' : 'Minimize run dock'}
		aria-expanded={!minimized}
	>
		<Icon name={minimized ? 'lucide:chevron-down' : 'lucide:chevron-up'} class="w-4 h-4" />
		<span class={tooltipClass} aria-hidden="true">{minimized ? 'Expand run dock' : 'Minimize run dock'}</span>
	</button>
	<button
		type="button"
		class="group relative inline-flex h-9 w-9 items-center justify-center rounded-lg text-slate-500 hover:bg-slate-100 dark:text-slate-400 dark:hover:bg-slate-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500"
		onclick={() => {
			mobileDevState.flutterRunDockOpen = false;
		}}
		title="Hide run dock"
		aria-label="Hide run dock"
	>
		<Icon name="lucide:x" class="w-4 h-4" />
		<span class={tooltipClass} aria-hidden="true">Hide run dock</span>
	</button>
	{#if error}
		<p class="absolute right-full top-0 mr-2 w-64 max-w-[calc(100vw-90px)] rounded-lg border border-rose-200 bg-rose-50 p-3 text-xs leading-5 text-rose-700 shadow-lg dark:border-rose-900/70 dark:bg-rose-950 dark:text-rose-300" role="alert">{error}</p>
	{/if}
</aside>
