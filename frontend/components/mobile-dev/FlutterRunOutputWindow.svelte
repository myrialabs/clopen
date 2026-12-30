<script lang="ts">
	import { cubicOut } from 'svelte/easing';
	import { scale } from 'svelte/transition';
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import FlutterLogcatView from '$frontend/components/mobile-dev/FlutterLogcatView.svelte';
	import { mobileDevState } from '$frontend/stores/features/mobile-dev.svelte';
	import { cleanTerminalOutput, processAnsiCodes } from '$frontend/utils/terminal-formatter';
	import { portal } from '$frontend/utils/portal';
	import { flutterRunState } from '$frontend/stores/features/flutter-run.svelte';
	import { flutterDevToolsUrl as getFlutterDevToolsUrl } from '$frontend/utils/mobile-dev-output';
	import { fitFloatingPanel } from '$frontend/utils/floating-panel';

	let panelElement = $state<HTMLElement | null>(null);
	let outputElement = $state<HTMLPreElement | null>(null);
	let panelPosition = $state<{ left: number; top: number } | null>(null);
	let drag = $state<{ pointerId: number; offsetX: number; offsetY: number } | null>(null);
	let panelHeight = $state<number | null>(null);
	let resizeDrag = $state<{ pointerId: number; startY: number; startHeight: number } | null>(null);
	let runOutputClearSequence = $state(0);
	const outputChunks = $derived(flutterRunState.output.filter((chunk) => chunk.sequence > runOutputClearSequence));
	const output = $derived(outputChunks.map((chunk) => chunk.data));
	const command = $derived(flutterRunState.command);
	const runStatus = $derived(mobileDevState.flutterRunStatus);
	const exitCode = $derived(flutterRunState.exitCode);
	const outputTruncated = $derived(flutterRunState.truncated && runOutputClearSequence === 0);
	const outputError = $derived(flutterRunState.error);
	let followRunOutput = $state(true);
	let lastRunOutputMode: 'run' | 'logcat' = 'run';
	let trackedRunSessionId: string | null = null;

	const formattedOutput = $derived(processAnsiCodes(cleanTerminalOutput(output.join(''))));
	const panelTitle = $derived.by(() => {
		if (mobileDevState.flutterRunOutputMode === 'logcat') return 'Android Logcat';
		return 'Flutter run output';
	});
	const panelDescription = $derived.by(() => {
		if (mobileDevState.flutterRunOutputMode === 'logcat') return 'Live logs from an emulator or Android device';
		return command || 'Waiting for Flutter command…';
	});
	const statusLabel = $derived.by(() => {
		if (outputError) return 'Output unavailable';
		if (runStatus === 'running') return 'Running';
		if (runStatus === 'stopping') return 'Stopping';
		if (runStatus === 'failed') return 'Failed';
		if (runStatus === 'exited') return exitCode === 0 ? 'Finished' : `Exited (${exitCode ?? 'unknown'})`;
		return 'Connecting…';
	});
	const flutterDevToolsUrl = $derived(getFlutterDevToolsUrl(output.join('')));

	$effect(() => {
		const sessionId = mobileDevState.flutterRunSessionId;
		if (sessionId !== trackedRunSessionId) {
			trackedRunSessionId = sessionId;
			runOutputClearSequence = 0;
		}
	});

	$effect(() => {
		const mode = mobileDevState.flutterRunOutputMode;
		output.length;
		const element = outputElement;
		if (mode !== 'run') {
			lastRunOutputMode = mode;
			return;
		}
		if (lastRunOutputMode !== 'run') followRunOutput = true;
		lastRunOutputMode = 'run';
		if (element && followRunOutput) element.scrollTop = element.scrollHeight;
	});

	function updateRunOutputFollow(): void {
		if (!outputElement) return;
		const distanceFromBottom = outputElement.scrollHeight - outputElement.scrollTop - outputElement.clientHeight;
		followRunOutput = distanceFromBottom < 48;
	}

	function startDrag(event: PointerEvent): void {
		if (event.button !== 0 || !panelElement) return;
		if (event.target instanceof Element && event.target.closest('button, a')) return;
		const rect = panelElement.getBoundingClientRect();
		panelPosition = { left: rect.left, top: rect.top };
		drag = { pointerId: event.pointerId, offsetX: event.clientX - rect.left, offsetY: event.clientY - rect.top };
		(event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
		event.preventDefault();
	}

	function movePanel(event: PointerEvent): void {
		if (!drag || drag.pointerId !== event.pointerId || !panelElement) return;
		const maxLeft = Math.max(8, window.innerWidth - panelElement.offsetWidth - 8);
		const maxTop = Math.max(8, window.innerHeight - panelElement.offsetHeight - 8);
		panelPosition = {
			left: Math.min(maxLeft, Math.max(8, event.clientX - drag.offsetX)),
			top: Math.min(maxTop, Math.max(8, event.clientY - drag.offsetY))
		};
	}

	function endDrag(event: PointerEvent): void {
		if (!drag || drag.pointerId !== event.pointerId) return;
		const handle = event.currentTarget as HTMLElement;
		if (handle.hasPointerCapture(event.pointerId)) handle.releasePointerCapture(event.pointerId);
		drag = null;
	}

	function setPanelHeight(height: number): void {
		if (!panelElement) return;
		const viewportMargin = window.innerWidth < 768 ? 180 : 24;
		const maxHeight = Math.max(180, window.innerHeight - viewportMargin);
		panelHeight = Math.min(maxHeight, Math.max(180, height));
	}

	function startResize(event: PointerEvent): void {
		if (event.button !== 0 || !panelElement) return;
		resizeDrag = {
			pointerId: event.pointerId,
			startY: event.clientY,
			startHeight: panelElement.getBoundingClientRect().height
		};
		(event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
		event.preventDefault();
	}

	function moveResize(event: PointerEvent): void {
		if (!resizeDrag || resizeDrag.pointerId !== event.pointerId) return;
		setPanelHeight(resizeDrag.startHeight + event.clientY - resizeDrag.startY);
	}

	function endResize(event: PointerEvent): void {
		if (!resizeDrag || resizeDrag.pointerId !== event.pointerId) return;
		const handle = event.currentTarget as HTMLElement;
		if (handle.hasPointerCapture(event.pointerId)) handle.releasePointerCapture(event.pointerId);
		resizeDrag = null;
	}

	function resizeWithKeyboard(event: KeyboardEvent): void {
		if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
		event.preventDefault();
		if (panelElement) setPanelHeight(panelElement.getBoundingClientRect().height + (event.key === 'ArrowUp' ? -32 : 32));
	}

	function clearRunOutput(): void {
		runOutputClearSequence = flutterRunState.output.at(-1)?.sequence ?? 0;
	}
</script>

{#if mobileDevState.flutterRunOutputOpen}
	<section
		use:portal
		use:fitFloatingPanel={{ getPosition: () => panelPosition, onPositionChange: (position) => (panelPosition = position) }}
		bind:this={panelElement}
		role="region"
		aria-labelledby="flutter-run-output-title"
		class="fixed left-1/2 top-1/2 z-[140] flex h-[min(45dvh,28rem)] max-h-[calc(100dvh-12rem)] min-h-[12rem] w-[min(50.667rem,calc(100vw-1.6rem))] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-xl border border-slate-200 bg-white shadow-2xl shadow-slate-950/25 md:h-[min(37.333rem,calc(100dvh-1.6rem))] md:max-h-[calc(100dvh-1.6rem)] dark:border-slate-700 dark:bg-slate-950"
		style={`${panelPosition ? `left:${panelPosition.left}px;top:${panelPosition.top}px;translate:none;transform:none;` : ''}${panelHeight !== null ? `height:${panelHeight}px;` : ''}`}
		transition:scale={{ duration: 130, easing: cubicOut, start: 0.98, opacity: 0 }}
	>
		<header
			class="flex shrink-0 cursor-grab touch-none items-center gap-3 border-b border-slate-200 bg-slate-50 px-3 py-2.5 select-none dark:border-slate-800 dark:bg-slate-900 {drag ? 'cursor-grabbing' : ''}"
			onpointerdown={startDrag}
			onpointermove={movePanel}
			onpointerup={endDrag}
			onpointercancel={endDrag}
		>
			<Icon name="lucide:grip-vertical" class="h-4 w-4 shrink-0 text-slate-400" />
			<div class="min-w-0 flex-1">
				<h2 id="flutter-run-output-title" class="text-sm font-semibold text-slate-900 dark:text-slate-100">{panelTitle}</h2>
				<p class="truncate font-mono text-xs text-slate-500 dark:text-slate-400" title={panelDescription}>{panelDescription}</p>
			</div>
			{#if mobileDevState.flutterRunOutputMode === 'run'}
				<span class="shrink-0 rounded-full bg-slate-200 px-2.5 py-1 text-xs font-medium text-slate-600 dark:bg-slate-800 dark:text-slate-300" aria-live="polite">{statusLabel}</span>
			{/if}
			{#if mobileDevState.flutterRunOutputMode === 'run' && flutterDevToolsUrl}
				<a
					href={flutterDevToolsUrl}
					target="_blank"
					rel="noopener noreferrer"
					class="inline-flex shrink-0 items-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium text-violet-700 hover:bg-violet-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500 dark:text-violet-300 dark:hover:bg-violet-950/40"
					title="Inspect app traffic in Flutter DevTools"
				>
					<Icon name="lucide:external-link" class="h-3.5 w-3.5" />
					DevTools
				</a>
			{/if}
			<button
				type="button"
				class="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-slate-500 hover:bg-slate-200 dark:text-slate-400 dark:hover:bg-slate-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500"
				onclick={() => (mobileDevState.flutterRunOutputOpen = false)}
				aria-label="Close run output"
				title="Close run output"
			>
				<Icon name="lucide:x" class="h-4 w-4" />
			</button>
		</header>
		<nav class="flex shrink-0 items-center gap-1 border-b border-slate-200 bg-slate-50 px-3 py-2 dark:border-slate-800 dark:bg-slate-900" role="tablist" aria-label="Run tools">
			<button
				type="button"
				role="tab"
				aria-selected={mobileDevState.flutterRunOutputMode === 'run'}
				class="rounded-md px-2.5 py-1.5 text-xs font-medium {mobileDevState.flutterRunOutputMode === 'run' ? 'bg-white text-slate-900 shadow-sm dark:bg-slate-800 dark:text-slate-100' : 'text-slate-500 hover:bg-white/70 dark:text-slate-400 dark:hover:bg-slate-800/70'} disabled:cursor-not-allowed disabled:opacity-40"
				disabled={!mobileDevState.flutterRunSessionId}
				onclick={() => (mobileDevState.flutterRunOutputMode = 'run')}
			>Run output</button>
			<button
				type="button"
				role="tab"
				aria-selected={mobileDevState.flutterRunOutputMode === 'logcat'}
				class="rounded-md px-2.5 py-1.5 text-xs font-medium {mobileDevState.flutterRunOutputMode === 'logcat' ? 'bg-white text-slate-900 shadow-sm dark:bg-slate-800 dark:text-slate-100' : 'text-slate-500 hover:bg-white/70 dark:text-slate-400 dark:hover:bg-slate-800/70'}"
				onclick={() => (mobileDevState.flutterRunOutputMode = 'logcat')}
			>Logcat</button>
			{#if mobileDevState.flutterRunOutputMode === 'run'}
				<button
					type="button"
					class="ml-auto inline-flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-medium text-slate-500 hover:bg-white/70 disabled:cursor-not-allowed disabled:opacity-40 dark:text-slate-400 dark:hover:bg-slate-800/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500"
					onclick={clearRunOutput}
					disabled={output.length === 0}
					aria-label="Clear Run output"
				>
					<Icon name="lucide:eraser" class="h-3.5 w-3.5" />
					Clear
				</button>
			{/if}
		</nav>
		<div class="flex min-h-0 flex-1 flex-col" hidden={mobileDevState.flutterRunOutputMode !== 'logcat'}>
			<FlutterLogcatView isActive={mobileDevState.flutterRunOutputMode === 'logcat'} />
		</div>
		{#if mobileDevState.flutterRunOutputMode === 'run'}
			{#if !mobileDevState.flutterRunSessionId}
				<div class="flex min-h-0 flex-1 items-center justify-center bg-slate-950 px-4 text-sm text-slate-400" role="status">No Flutter run session is available.</div>
			{:else}
				{#if outputTruncated}
					<p class="shrink-0 border-b border-amber-200 bg-amber-50 px-3 py-1.5 text-xs text-amber-800 dark:border-amber-900/50 dark:bg-amber-950/30 dark:text-amber-300">Earlier output was truncated by the run session buffer.</p>
				{/if}
				{#if outputError}
					<p class="shrink-0 border-b border-rose-200 bg-rose-50 px-3 py-1.5 text-xs text-rose-700 dark:border-rose-900/50 dark:bg-rose-950/30 dark:text-rose-300" role="alert">{outputError}</p>
				{/if}
				{#if output.length > 0}
					<pre bind:this={outputElement} onscroll={updateRunOutputFollow} class="min-h-0 flex-1 overflow-auto whitespace-pre-wrap break-words bg-slate-950 px-4 py-3 font-mono text-xs leading-5 text-slate-200" aria-live="polite">{@html formattedOutput}</pre>
				{:else}
					<div class="flex min-h-0 flex-1 items-center justify-center bg-slate-950 px-4 text-sm text-slate-400" role="status">{outputError || 'Waiting for Flutter output…'}</div>
				{/if}
			{/if}
		{/if}
		<button
			type="button"
			class="flex h-4 shrink-0 cursor-ns-resize touch-none items-center justify-center border-t border-slate-800 bg-slate-900 text-slate-500 hover:text-slate-300 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-violet-500"
			onpointerdown={startResize}
			onpointermove={moveResize}
			onpointerup={endResize}
			onpointercancel={endResize}
			onkeydown={resizeWithKeyboard}
			aria-label="Resize log panel height"
			title="Drag to resize log height; arrow keys adjust"
		>
			<Icon name="lucide:grip-horizontal" class="h-3 w-8" />
		</button>
	</section>
{/if}
