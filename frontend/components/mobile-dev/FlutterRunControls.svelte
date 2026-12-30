<script lang="ts">
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import { mobileDevState, setMobileDevProjectTarget } from '$frontend/stores/features/mobile-dev.svelte';
	import {
		flutterRunState,
		startFlutterCommand,
		sendFlutterInput as sendFlutterRunInput,
		stopFlutterCommand as stopFlutterProject
	} from '$frontend/stores/features/flutter-run.svelte';
	import { flutterDevToolsUrl as getFlutterDevToolsUrl } from '$frontend/utils/mobile-dev-output';
	import { cleanTerminalOutput, processAnsiCodes } from '$frontend/utils/terminal-formatter';
	import type { MobileDevInspection, MobileFvmState, MobileFlutterProjectScan } from '$shared/types/mobile-dev';
	interface Props {
		inspection: MobileDevInspection | null;
		fvmState: MobileFvmState | null;
		projectScan: MobileFlutterProjectScan;
		isScanningProject: boolean;
		selectedAvd: string;
		emulatorReady: boolean;
		runArguments: string;
		selectedMakeTarget: string;
		onShowRunDock: () => void;
		onManageTools: () => void;
	}
	let {
		inspection,
		fvmState,
		projectScan,
		isScanningProject,
		selectedAvd,
		emulatorReady,
		runArguments = $bindable(''),
		selectedMakeTarget = $bindable(''),
		onShowRunDock: showRunDock,
		onManageTools
	}: Props = $props();
	const isStartingFlutterRun = $derived(flutterRunState.starting);
	const isSendingFlutterRunInput = $derived(flutterRunState.sending);
	const flutterRunSessionId = $derived(mobileDevState.flutterRunSessionId);
	const flutterRunAction = $derived(mobileDevState.flutterRunAction);
	const flutterRunStatus = $derived(mobileDevState.flutterRunStatus);
	const flutterRunCommand = $derived(flutterRunState.command);
	const flutterRunOutput = $derived(flutterRunState.output.map((chunk) => chunk.data));
	const flutterRunError = $derived(flutterRunState.error);
	const canRunFlutterProject = $derived(
		Boolean(
			!isScanningProject &&
			projectScan?.isFlutterProject &&
			selectedAvd &&
			emulatorReady &&
			(selectedMakeTarget
				? projectScan.makeTargets.includes(selectedMakeTarget)
				: fvmState?.installed || inspection?.flutter.installed)
		)
	);
	const runCommandPreview = $derived(
		selectedMakeTarget
			? `make ${selectedMakeTarget}`
			: `${fvmState?.installed ? 'fvm flutter' : 'flutter'} run -d ${selectedAvd}${runArguments.trim() ? ` ${runArguments.trim()}` : ''}`
	);
	const flutterDevToolsUrl = $derived(
		flutterRunAction === 'run' && flutterRunStatus === 'running' ? getFlutterDevToolsUrl(flutterRunOutput.join('')) : null
	);
	async function startFlutterProject(): Promise<void> {
		if (!canRunFlutterProject || isScanningProject || !projectScan) return;
		const target = projectScan.projectId
			? { projectId: projectScan.projectId }
			: { path: mobileDevState.projectTarget.folderPath };
		await startFlutterCommand('run', {
			...target,
			avdName: selectedAvd,
			runArguments,
			makeTarget: selectedMakeTarget || undefined
		});
	}

	function updateRunArguments(value: string): void {
		runArguments = value;
		const projectId = projectScan?.projectId ?? mobileDevState.projectTarget.projectId;
		setMobileDevProjectTarget(
			mobileDevState.projectTarget.folderPath ? null : projectId,
			mobileDevState.projectTarget.folderPath,
			selectedAvd,
			value,
			selectedMakeTarget
		);
	}

	function updateMakeTarget(value: string): void {
		selectedMakeTarget = value;
		const projectId = projectScan?.projectId ?? mobileDevState.projectTarget.projectId;
		setMobileDevProjectTarget(
			mobileDevState.projectTarget.folderPath ? null : projectId,
			mobileDevState.projectTarget.folderPath,
			selectedAvd,
			runArguments,
			value
		);
	}
</script>

<div class="rounded-xl border border-slate-200 dark:border-slate-700/50 bg-white dark:bg-slate-800/50 p-4 space-y-2.5">
	<div class="flex flex-wrap items-center justify-between gap-2">
		<h4 class="text-sm font-semibold text-slate-900 dark:text-slate-100">Run on emulator</h4>
		{#if flutterRunStatus === 'running'}
			<span class="text-xs text-emerald-700 dark:text-emerald-400">Running</span>
		{:else if flutterRunStatus === 'stopping'}
			<span class="text-xs text-amber-700 dark:text-amber-400">Stopping</span>
		{:else if flutterRunStatus === 'failed'}
			<span class="text-xs text-rose-700 dark:text-rose-400">Run failed</span>
		{:else if flutterRunStatus === 'exited'}
			<span class="text-xs text-slate-500 dark:text-slate-400">Exited{flutterRunStatus && flutterRunCommand ? ` · ${flutterRunCommand}` : ''}</span>
		{/if}
	</div>
	{#if selectedMakeTarget}
		<p class="text-xs leading-5 text-slate-500 dark:text-slate-400">Runs this Makefile target from the selected project folder.</p>
	{:else}
		<p class="text-xs leading-5 text-slate-500 dark:text-slate-400">Uses the project’s FVM version and `.fvmrc` when present.</p>
	{/if}
	{#if projectScan.makeTargets.length > 0}
		<div class="space-y-1.5">
			<label class="text-xs font-medium text-slate-700 dark:text-slate-300" for="flutter-run-target">Run command</label>
			<select
				id="flutter-run-target"
				class="w-full h-10 px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-sm text-slate-800 dark:text-slate-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500 disabled:opacity-60"
				value={selectedMakeTarget}
				onchange={(event) => updateMakeTarget(event.currentTarget.value)}
				disabled={isStartingFlutterRun || flutterRunStatus === 'running' || flutterRunStatus === 'stopping'}
			>
				<option value="">Flutter run</option>
				{#each projectScan.makeTargets as target (target)}
					<option value={target}>make {target}</option>
				{/each}
			</select>
		</div>
	{/if}
	{#if !selectedMakeTarget}
		<div class="space-y-1.5">
			<label class="text-xs font-medium text-slate-700 dark:text-slate-300" for="flutter-run-arguments">Additional Run arguments</label>
			<input
				id="flutter-run-arguments"
				class="w-full h-9 px-3 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-mono text-slate-800 dark:text-slate-200 placeholder:text-slate-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500"
				value={runArguments}
				oninput={(event) => updateRunArguments(event.currentTarget.value)}
				placeholder="--flavor staging --dart-define=KEY=value"
				disabled={isStartingFlutterRun || flutterRunStatus === 'running' || flutterRunStatus === 'stopping'}
			/>
			<p class="text-xs text-slate-500 dark:text-slate-400">clopen saves these arguments with the project and adds them to <code class="font-mono">flutter run</code>.</p>
		</div>
	{/if}
	<p class="truncate font-mono text-xs text-slate-500 dark:text-slate-400" title={runCommandPreview}>{runCommandPreview}</p>
	{#if isStartingFlutterRun}
		<button type="button" class="inline-flex items-center justify-center gap-2 h-9 px-3 rounded-lg border border-slate-300 dark:border-slate-700 text-xs font-medium text-slate-600 dark:text-slate-300 disabled:opacity-60" disabled>
			<Icon name="lucide:loader-circle" class="w-4 h-4 animate-spin" />
			Starting Flutter…
		</button>
	{:else if (flutterRunStatus === 'running' || flutterRunStatus === 'stopping') && flutterRunAction === 'run'}
		<div class="flex flex-wrap gap-2">
			<button type="button" class="h-9 px-3 rounded-lg border border-slate-300 dark:border-slate-700 text-xs font-medium text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800" onclick={showRunDock}>Show run dock</button>
			<button
				type="button"
				class="inline-flex items-center justify-center gap-1.5 h-9 px-3 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-medium text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50"
				onclick={() => void sendFlutterRunInput('hot-reload')}
				disabled={flutterRunStatus !== 'running' || isSendingFlutterRunInput}
			>
				<Icon name="lucide:refresh-cw" class="w-3.5 h-3.5" />
				Hot reload
			</button>
			<button
				type="button"
				class="inline-flex items-center justify-center gap-1.5 h-9 px-3 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-medium text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50"
				onclick={() => void sendFlutterRunInput('hot-restart')}
				disabled={flutterRunStatus !== 'running' || isSendingFlutterRunInput}
			>
				<Icon name="lucide:rotate-cw" class="w-3.5 h-3.5" />
				Hot restart
			</button>
			<button
				type="button"
				class="inline-flex items-center justify-center gap-1.5 h-9 px-3 rounded-lg border border-rose-300 dark:border-rose-900/70 bg-white dark:bg-slate-900 text-xs font-medium text-rose-700 dark:text-rose-300 hover:bg-rose-50 dark:hover:bg-rose-950/40 disabled:opacity-50"
				onclick={() => void stopFlutterProject()}
				disabled={flutterRunStatus === 'stopping'}
			>
				{#if flutterRunStatus === 'stopping'}<Icon name="lucide:loader-circle" class="w-3.5 h-3.5 animate-spin" />{:else}<Icon name="lucide:square" class="w-3.5 h-3.5" />{/if}
				Stop run
			</button>
		</div>
	{:else if flutterRunStatus === 'running' || flutterRunStatus === 'stopping'}
		<p class="text-xs text-slate-500 dark:text-slate-400">A toolchain check is active in Settings.</p>
		<button type="button" class="text-xs font-medium text-violet-700 dark:text-violet-300 hover:underline underline-offset-2" onclick={onManageTools}>Manage tools</button>
	{:else}
		<div class="flex flex-wrap items-center gap-2">
			<button
				type="button"
				class="inline-flex items-center justify-center gap-2 h-9 px-3 rounded-lg bg-violet-600 text-white text-xs font-medium hover:bg-violet-700 disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500"
				onclick={() => void startFlutterProject()}
				disabled={!canRunFlutterProject || isStartingFlutterRun}
			>
				<Icon name="lucide:play" class="w-3.5 h-3.5" />
				Run
			</button>
			<button type="button" class="inline-flex items-center justify-center h-9 px-3 rounded-lg border border-slate-300 dark:border-slate-700 text-xs font-medium text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800" onclick={showRunDock}>Open run dock</button>
		</div>
		{#if !emulatorReady}
			<p class="text-xs text-slate-500 dark:text-slate-400">Start the selected emulator before running the project.</p>
		{:else if !selectedMakeTarget && !fvmState?.installed && !inspection?.flutter.installed}
			<p class="text-xs text-slate-500 dark:text-slate-400">Configure a Flutter SDK in Settings before running this project.</p>
		{/if}
	{/if}
	{#if (flutterRunAction === 'run' || flutterRunState.errorAction === 'run') && flutterRunError}<p class="text-xs text-rose-600 dark:text-rose-400" role="alert">{flutterRunError}</p>{/if}
	{#if flutterRunAction === 'run' && flutterRunSessionId && flutterRunOutput.length > 0}
		<div class="overflow-hidden rounded-lg border border-slate-200 dark:border-slate-800">
			<div class="flex items-center gap-3 border-b border-slate-200 dark:border-slate-800 px-3 py-2">
				<p class="min-w-0 flex-1 truncate font-mono text-xs text-slate-500 dark:text-slate-400" title={flutterRunCommand}>{flutterRunCommand}</p>
				{#if flutterDevToolsUrl}
					<a
						href={flutterDevToolsUrl}
						target="_blank"
						rel="noopener noreferrer"
						class="inline-flex shrink-0 items-center gap-1.5 text-xs font-medium text-violet-700 hover:underline dark:text-violet-300 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500"
						title="Inspect app traffic in Flutter DevTools"
					>
						<Icon name="lucide:external-link" class="h-3.5 w-3.5" />
						Open DevTools
					</a>
				{/if}
			</div>
			<pre class="max-h-48 overflow-auto whitespace-pre-wrap break-words bg-slate-950 px-3 py-2 text-xs leading-5 text-slate-200" aria-live="polite">{@html processAnsiCodes(cleanTerminalOutput(flutterRunOutput.join('')))}</pre>
		</div>
	{/if}
</div>
