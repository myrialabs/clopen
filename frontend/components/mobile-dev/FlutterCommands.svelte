<script lang="ts">
	import Button from '$frontend/components/common/display/Button.svelte';
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import { mobileDevState } from '$frontend/stores/features/mobile-dev.svelte';
	import {
		flutterRunState,
		startFlutterCommand,
		sendFlutterInput,
		stopFlutterCommand
	} from '$frontend/stores/features/flutter-run.svelte';
	import { cleanTerminalOutput, processAnsiCodes } from '$frontend/utils/terminal-formatter';
	import type {
		MobileDevInspection,
		MobileFvmState,
		MobileFlutterCommandAction,
		MobileFlutterProjectScan
	} from '$shared/types/mobile-dev';

	interface Props {
		scope: 'project' | 'toolchain';
		inspection: MobileDevInspection | null;
		fvmState: MobileFvmState | null;
		projectScan?: MobileFlutterProjectScan | null;
		isScanningProject?: boolean;
		onOpenOther?: () => void;
	}
	const { scope, inspection, fvmState, projectScan = null, isScanningProject = false, onOpenOther }: Props = $props();
	type ToolAction = Exclude<MobileFlutterCommandAction, 'run'>;
	const toolchainTools: { action: ToolAction; label: string }[] = [
		{ action: 'doctor', label: 'Doctor' },
		{ action: 'licenses', label: 'Review Android licenses' }
	];
	const projectTools: { action: ToolAction; label: string }[] = [
		{ action: 'pub-get', label: 'Pub get' },
		{ action: 'analyze', label: 'Analyze' },
		{ action: 'clean', label: 'Clean' }
	];
	const tools = $derived(scope === 'toolchain' ? toolchainTools : projectTools);
	const action = $derived(mobileDevState.flutterRunAction);
	const status = $derived(mobileDevState.flutterRunStatus);
	const active = $derived(status === 'running' || status === 'stopping');
	const inScope = $derived(tools.some((tool) => tool.action === action));
	const errorInScope = $derived(tools.some((tool) => tool.action === flutterRunState.errorAction));
	const canRun = $derived(
		scope === 'project'
			? Boolean(
					!isScanningProject && projectScan?.isFlutterProject && (fvmState?.installed || inspection?.flutter.installed)
				)
			: Boolean(fvmState?.installed ? fvmState.globalVersion : inspection?.flutter.installed)
	);
	const output = $derived(
		processAnsiCodes(cleanTerminalOutput(flutterRunState.output.map((chunk) => chunk.data).join('')))
	);
	const headingId = $derived(`mobile-dev-${scope}-commands-heading`);

	async function start(action: ToolAction): Promise<void> {
		if (!canRun) return;
		if (scope === 'toolchain') {
			await startFlutterCommand(action);
			return;
		}
		if (!projectScan) return;
		const target = projectScan.projectId
			? { projectId: projectScan.projectId }
			: { path: mobileDevState.projectTarget.folderPath };
		await startFlutterCommand(action, target);
	}
</script>

<section
	aria-labelledby={headingId}
	class="space-y-3 rounded-xl border border-slate-200 dark:border-slate-700/50 bg-white dark:bg-slate-800/50 p-4"
>
	<div>
		<h3 id={headingId} class="text-sm font-semibold text-slate-900 dark:text-slate-100">{scope === 'project' ? 'Project commands' : 'Toolchain checks'}</h3>
		<p class="mt-1 text-xs leading-5 text-slate-500 dark:text-slate-400">
			{scope === 'project' ? 'Run commands in the selected Flutter project.' : 'Check the FVM default SDK or standalone Flutter on PATH. No project is required.'}
		</p>
	</div>
	{#if flutterRunState.starting}
		<p class="text-xs text-slate-500 dark:text-slate-400" role="status">Starting Flutter command…</p>
	{:else if active && !inScope}
		<div class="flex flex-wrap items-center gap-2">
			<p class="text-xs text-slate-500 dark:text-slate-400">
				{action === 'run' ? 'Flutter app is running. Stop it before starting another command.' : `A Flutter command is active in ${scope === 'project' ? 'Settings' : 'Mobile Dev'}.`}
			</p>
			{#if onOpenOther && (scope === 'toolchain' || action !== 'run')}
				<Button size="sm" variant="ghost" onclick={onOpenOther}>Open {scope === 'project' ? 'Settings' : 'Mobile Dev'}</Button>
			{/if}
		</div>
	{:else if active}
		<div class="flex flex-wrap items-center gap-2">
			<span class="mr-auto min-w-0 truncate font-mono text-xs text-slate-500 dark:text-slate-400" title={flutterRunState.command}>{flutterRunState.command}</span>
			{#if action === 'licenses' && status === 'running'}
				<Button size="sm" onclick={() => void sendFlutterInput('license-accept')} disabled={flutterRunState.sending}>Accept current license</Button>
				<Button size="sm" variant="outline" onclick={() => void sendFlutterInput('license-reject')} disabled={flutterRunState.sending}>Reject</Button>
			{/if}
			<Button size="sm" variant="outline" onclick={() => void stopFlutterCommand()} disabled={status === 'stopping'}>
				<Icon name={status === 'stopping' ? 'lucide:loader-circle' : 'lucide:square'} class={`mr-1.5 h-3.5 w-3.5 ${status === 'stopping' ? 'animate-spin' : ''}`} />
				{status === 'stopping' ? 'Stopping…' : 'Stop command'}
			</Button>
		</div>
	{:else}
		<div class="flex flex-wrap gap-2">
			{#each tools as tool (tool.action)}
				<Button size="sm" variant="outline" onclick={() => void start(tool.action)} disabled={!canRun}>{tool.label}</Button>
			{/each}
		</div>
		{#if !canRun}
			<p class="text-xs text-slate-500 dark:text-slate-400">
				{scope === 'project' ? 'Scan a Flutter project and configure its SDK to enable project commands.' : fvmState?.installed ? 'Set an FVM default SDK in Flutter before running these checks.' : 'Install Flutter or FVM to enable toolchain checks.'}
			</p>
		{/if}
	{/if}
	{#if errorInScope && flutterRunState.error}
		<p class="text-xs text-rose-600 dark:text-rose-400" role="alert">{flutterRunState.error}</p>
	{/if}
	{#if inScope && mobileDevState.flutterRunSessionId && flutterRunState.output.length > 0}
		<div class="overflow-hidden rounded-lg border border-slate-200 dark:border-slate-800">
			<pre class="max-h-48 overflow-auto whitespace-pre-wrap break-words bg-slate-950 px-3 py-2 text-xs leading-5 text-slate-200" aria-live="polite">{@html output}</pre>
		</div>
	{/if}
</section>
