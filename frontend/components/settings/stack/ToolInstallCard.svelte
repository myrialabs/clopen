<script lang="ts">
	import { onMount, onDestroy, tick } from 'svelte';
	import { browser } from '$frontend/app-environment';
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import Dialog from '$frontend/components/common/overlay/Dialog.svelte';
	import ws from '$frontend/utils/ws';
	import { getToolIcon } from '$shared/constants/tool-icons';
	import type { AndroidAvdSelection } from '$shared/types/mobile-dev';
	import type { TerminalViewerHandle } from '@myrialabs/ptykit/client';

	type ToolId = 'git' | 'claude' | 'opencode' | 'copilot' | 'codex' | 'qwen' | 'pi' | 'cline' | 'grok-build' | 'chrome' | 'mobile-java' | 'mobile-android-cli' | 'mobile-android-sdk' | 'mobile-android-avd' | 'mobile-fvm' | 'mobile-flutter-version';
	type SessionStatus = 'running' | 'success' | 'failed' | 'cancelled';

	interface ManualInstruction {
		label: string;
		command: string;
		docs?: string;
	}

	interface RecipeDTO {
		tool: ToolId;
		autoInstallable: boolean;
		unavailableReason?: string;
		displayCommand?: string;
		missingPrereqs: ToolId[];
		manualInstructions: ManualInstruction[];
		pendingCurlDownload?: {
			version: string;
			url: string;
			sha256: string;
			archKey: string;
		};
	}

	interface ToolStatusDTO {
		tool: ToolId;
		installed: boolean;
		version: string | null;
		source: string | null;
		requiredVersion?: string | null;
		needsUpdate?: boolean;
	}

	interface ActiveSession {
		sessionId: string;
		tool: ToolId;
		status: SessionStatus;
		exitCode: number | null;
		startedAt: number;
		endedAt: number | null;
		totalLines: number;
		recentLines: string[];
		displayCommand: string;
	}

	interface Props {
		tool: ToolId;
		title: string;
		description: string;
		installAllowed?: boolean;
		acceptLicenses?: boolean;
		androidAvd?: AndroidAvdSelection;
		/** Unfolded from the start: the card is here because the tool is missing. */
		startOpen?: boolean;
		onInstalled?: () => void;
	}

	const {
		tool,
		title,
		description,
		installAllowed = true,
		acceptLicenses = false,
		androidAvd,
		startOpen = false,
		onInstalled
	}: Props = $props();

	// Brand icon for this tool, resolved from the shared SSOT (engine icons reuse
	// the ENGINES registry; Git/Chrome come from tool-icons.ts).
	const icon = $derived(getToolIcon(tool));

	// Engines are pinned to the version clopen was built and tested against
	// (single source of truth in package.json), so they are not independently
	// updatable — hide the update-check affordance for them. Only host tools
	// (git, chrome) self-update.
	const PINNED_ENGINE_TOOLS = new Set<ToolId>(['claude', 'opencode', 'copilot', 'codex', 'qwen', 'pi', 'cline', 'grok-build']);
	const skipUpdateCheck = $derived(PINNED_ENGINE_TOOLS.has(tool) || tool.startsWith('mobile-'));

	let status = $state<ToolStatusDTO | null>(null);
	let recipe = $state<RecipeDTO | null>(null);
	let isLoading = $state(true);

	// Collapsed by default so the Stack list stays compact with many tools;
	// expands to reveal version, actions, and live install output.
	// svelte-ignore state_referenced_locally
	let expanded = $state(startOpen);

	let sessionId = $state<string | null>(null);
	let sessionStatus = $state<SessionStatus | null>(null);
	let exitCode = $state<number | null>(null);

	let confirmInstallOpen = $state(false);
	let confirmUpdateOpen = $state(false);
	let confirmCancelOpen = $state(false);
	let manualOpen = $state(false);
	let errorMessage = $state<string | null>(null);

	type UpdateCheckState = 'idle' | 'checking' | 'update-available' | 'up-to-date' | 'check-failed';
	let updateCheckState = $state<UpdateCheckState>('idle');
	let latestVersion = $state<string | null>(null);

	let commandCopied = $state(false);
	let commandCopiedTimer: ReturnType<typeof setTimeout> | null = null;

	let termContainer = $state<HTMLDivElement | null>(null);
	let viewer: TerminalViewerHandle | null = null;
	let terminalReady = $state(false);
	let pendingBuffer = '';
	let terminalInitToken = 0;
	const cleanups: Array<() => void> = [];

	const isRunning = $derived(sessionStatus === 'running');
	const hasSession = $derived(sessionId !== null && sessionStatus !== null);


	const confirmMessage = $derived.by(() => {
		if (!recipe) return '';
		const lines = [
			'The following command will run on the clopen server:',
			recipe.displayCommand ?? ''
		];
		if (recipe.pendingCurlDownload) {
			const { version, url, sha256, archKey } = recipe.pendingCurlDownload;
			lines.push(
				'',
				'This installer needs curl, which is not present on the server.',
				`Clopen will first download a verified static curl (${archKey}, v${version}):`,
				url,
				`SHA256: ${sha256}`
			);
		}
		return lines.join('\n');
	});

	async function refresh() {
		isLoading = true;
		updateCheckState = 'idle';
		latestVersion = null;
		try {
			const res = await ws.http('stack:status', { tool, androidAvd });
			status = res.status;
			recipe = res.recipe;
			if (res.activeSession && res.activeSession.status === 'running' && !sessionId) {
				attachSession(res.activeSession);
			}
		} catch {
			status = null;
			recipe = null;
		}
		isLoading = false;
	}

	function attachSession(session: ActiveSession) {
		expanded = true;
		sessionId = session.sessionId;
		sessionStatus = session.status;
		exitCode = session.exitCode;
		const replay = session.recentLines.join('\r\n');
		if (replay) writeToTerminal(replay + '\r\n');
	}

	function writeToTerminal(data: string) {
		if (viewer) {
			viewer.write(data);
		} else {
			pendingBuffer += data;
		}
	}

	async function initTerminal(container: HTMLDivElement) {
		if (!browser || viewer) return;
		const token = ++terminalInitToken;

		const { mountViewer } = await import('@myrialabs/ptykit/client');
		const mounted = await mountViewer(container, {
			// theme, font family, scrollback, convertEol, cursor all default in PtyKit;
			// only the compact log-panel font size + grid are app-specific.
			theme: 'dark',
			fontSize: 11,
			cols: 120,
			rows: 18
		});
		// The panel may have unmounted (session dismissed) or a newer mount may
		// have started while the viewer module was loading.
		if (token !== terminalInitToken || termContainer !== container) {
			mounted.dispose();
			return;
		}
		viewer = mounted;
		terminalReady = true;

		if (pendingBuffer) {
			viewer.write(pendingBuffer);
			pendingBuffer = '';
		}
	}

	function disposeTerminal() {
		terminalInitToken += 1;
		if (viewer) {
			viewer.dispose();
			viewer = null;
			terminalReady = false;
		}
	}

	$effect(() => {
		const container = termContainer;
		if (!container) {
			// Output panel unmounted (Dismiss / success): drop the old viewer so a
			// later install mounts a fresh one into the new container.
			disposeTerminal();
			return;
		}
		if (!viewer) void initTerminal(container);
		return () => disposeTerminal();
	});

	onMount(() => {
		cleanups.push(
			ws.on('stack:install-started', (payload) => {
				if (payload.tool !== tool) return;
				expanded = true;
				sessionId = payload.sessionId;
				sessionStatus = 'running';
				exitCode = null;
				errorMessage = null;
				pendingBuffer = '';
				viewer?.clear();
			}),
			ws.on('stack:install-stream', (payload) => {
				if (payload.sessionId !== sessionId) return;
				writeToTerminal(payload.line + '\r\n');
			}),
			ws.on('stack:install-finished', (payload) => {
				if (payload.sessionId !== sessionId) return;
				sessionStatus = payload.status;
				exitCode = payload.exitCode;
				if (payload.status === 'success') {
					dismissSession();
					refresh();
					onInstalled?.();
				}
			})
		);
		refresh();
	});

	onDestroy(() => {
		for (const cleanup of cleanups) cleanup();
		cleanups.length = 0;
		if (commandCopiedTimer) clearTimeout(commandCopiedTimer);
		disposeTerminal();
	});

	function requestInstall() {
		if (!installAllowed) return;
		errorMessage = null;
		confirmInstallOpen = true;
	}

	function requestUpdate() {
		errorMessage = null;
		confirmUpdateOpen = true;
	}

	async function checkForUpdates() {
		if (!status?.installed) return;
		updateCheckState = 'checking';
		try {
			const res = await ws.http('stack:check-update', {
				tool,
				installedVersion: status.version
			});
			latestVersion = res.latestVersion;
			if (res.hasUpdate === null) {
				updateCheckState = 'check-failed';
			} else if (res.hasUpdate) {
				updateCheckState = 'update-available';
			} else {
				updateCheckState = 'up-to-date';
			}
		} catch {
			updateCheckState = 'check-failed';
		}
	}

	async function doInstall() {
		if (!recipe?.autoInstallable || !installAllowed) return;
		expanded = true;
		errorMessage = null;
		exitCode = null;
		sessionId = null;
		sessionStatus = 'running';
		pendingBuffer = '';
		viewer?.clear();
		await tick();
		try {
			const res = await ws.http('stack:install-start', { tool, acceptLicenses, androidAvd });
			sessionId = res.sessionId;
		} catch (err: unknown) {
			errorMessage = err instanceof Error ? err.message : 'Failed to start install';
			sessionStatus = null;
		}
	}

	function requestCancel() {
		if (!sessionId) return;
		confirmCancelOpen = true;
	}

	async function doCancel() {
		if (!sessionId) return;
		try {
			await ws.http('stack:install-cancel', { sessionId });
		} catch {
			// Ignore — status will update via stream event
		}
	}

	function dismissSession() {
		sessionId = null;
		sessionStatus = null;
		exitCode = null;
		errorMessage = null;
		pendingBuffer = '';
		viewer?.clear();
	}

	async function copyToClipboard(text: string) {
		try {
			await navigator.clipboard.writeText(text);
			commandCopied = true;
			if (commandCopiedTimer) clearTimeout(commandCopiedTimer);
			commandCopiedTimer = setTimeout(() => { commandCopied = false; }, 2000);
		} catch {
			// Ignore
		}
	}
</script>

<div class="rounded-xl border border-slate-200 dark:border-slate-700/50 bg-white dark:bg-slate-800/50 overflow-hidden">
	<button
		type="button"
		class="w-full flex items-center justify-between gap-3 px-4 py-3 text-left transition-colors hover:bg-slate-50 dark:hover:bg-slate-800/80"
		onclick={() => (expanded = !expanded)}
		aria-expanded={expanded}
	>
		<div class="flex items-center gap-3 min-w-0">
			{#if icon}
				{#if icon.light === icon.dark}
					<!-- Single-tone / full-colour mark (e.g. Git, Chrome): one copy avoids duplicate SVG ids. -->
					<div class="shrink-0 flex items-center justify-center w-5 h-5 [&>svg]:w-full [&>svg]:h-full">{@html icon.light}</div>
				{:else}
					<div class="shrink-0 flex dark:hidden items-center justify-center w-5 h-5 [&>svg]:w-full [&>svg]:h-full">{@html icon.light}</div>
					<div class="shrink-0 hidden dark:flex items-center justify-center w-5 h-5 [&>svg]:w-full [&>svg]:h-full">{@html icon.dark}</div>
				{/if}
			{/if}
			<div class="min-w-0">
				<h3 class="font-semibold text-slate-900 dark:text-slate-100 truncate">{title}</h3>
				<p class="text-xs text-slate-500 dark:text-slate-400 truncate">{description}</p>
			</div>
		</div>

		<div class="flex items-center gap-2 shrink-0">
			{#if isLoading}
				<span class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium bg-slate-100 dark:bg-slate-700 text-slate-500 dark:text-slate-400">
					<Icon name="lucide:loader" class="w-3 h-3 animate-spin" />
					Checking...
				</span>
			{:else if status?.installed && status.needsUpdate}
				<span class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium bg-amber-100 dark:bg-amber-900/30 text-amber-700 dark:text-amber-400">
					<span class="w-1.5 h-1.5 rounded-full bg-amber-500"></span>
					Update required
				</span>
			{:else if status?.installed}
				<span class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium bg-green-100 dark:bg-green-900/30 text-green-700 dark:text-green-400">
					<span class="w-1.5 h-1.5 rounded-full bg-green-500"></span>
					Installed
				</span>
			{:else}
				<span class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium bg-red-100 dark:bg-red-900/30 text-red-700 dark:text-red-400">
					<span class="w-1.5 h-1.5 rounded-full bg-red-500"></span>
					Not Installed
				</span>
			{/if}
			<Icon name="lucide:chevron-down" class="w-4 h-4 text-slate-400 transition-transform {expanded ? 'rotate-180' : ''}" />
		</div>
	</button>

	{#if expanded}
	<div class="px-4 py-4 space-y-3 border-t border-slate-200 dark:border-slate-700/50">
		{#if isLoading}
			<div class="flex items-center justify-center py-6">
				<Icon name="lucide:loader" class="w-5 h-5 animate-spin text-slate-400" />
			</div>
		{:else if status}
			{#if status.installed}
				<div class="flex items-center gap-2 text-sm text-slate-600 dark:text-slate-300">
					<Icon name="lucide:tag" class="w-4 h-4 text-slate-400" />
					<span>Version: <span class="font-mono font-medium text-slate-900 dark:text-slate-100">{status.version || 'Unknown'}</span></span>
				</div>
				{#if status.needsUpdate && status.requiredVersion}
					<div class="flex items-center gap-2 text-xs text-amber-700 dark:text-amber-400">
						<Icon name="lucide:circle-alert" class="w-3.5 h-3.5 shrink-0" />
						<span>Update to <span class="font-mono font-medium">{status.requiredVersion}</span> required before this agent can be used.</span>
					</div>
				{/if}
				{#if status.source}
					<div class="flex items-center gap-2 text-xs text-slate-500 dark:text-slate-400">
						<Icon name="lucide:folder" class="w-3.5 h-3.5 shrink-0" />
						<span class="font-mono truncate">{status.source}</span>
					</div>
				{/if}
			{/if}

			{#if hasSession}
				<!-- Live / recent install output -->
				<div class="rounded-lg border border-slate-200 dark:border-slate-700/50 bg-slate-950 overflow-hidden">
					<div class="flex items-center justify-between px-3 py-1.5 bg-slate-900 border-b border-slate-800 text-xs">
						<div class="flex items-center gap-2 text-slate-300">
							{#if isRunning}
								<Icon name="lucide:loader" class="w-3.5 h-3.5 animate-spin text-violet-400" />
								<span>Installing...</span>
							{:else if sessionStatus === 'success'}
								<Icon name="lucide:circle-check" class="w-3.5 h-3.5 text-green-400" />
								<span class="text-green-400">Success</span>
							{:else if sessionStatus === 'cancelled'}
								<Icon name="lucide:circle-slash" class="w-3.5 h-3.5 text-amber-400" />
								<span class="text-amber-400">Cancelled</span>
							{:else}
								<Icon name="lucide:circle-x" class="w-3.5 h-3.5 text-red-400" />
								<span class="text-red-400">Failed{exitCode !== null ? ` (exit ${exitCode})` : ''}</span>
							{/if}
						</div>
						{#if !isRunning}
							<button
								type="button"
								class="text-2xs text-slate-400 hover:text-slate-200 transition-colors"
								onclick={dismissSession}
							>
								Dismiss
							</button>
						{/if}
					</div>
					<div
						bind:this={termContainer}
						class="px-2 py-2 bg-slate-950 h-60"
					></div>
				</div>
			{/if}

			{#if errorMessage}
				<div class="flex items-start gap-2 p-3 rounded-lg bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800/50">
					<Icon name="lucide:circle-alert" class="w-4 h-4 shrink-0 mt-0.5 text-red-600 dark:text-red-400" />
					<span class="text-xs text-red-700 dark:text-red-300">{errorMessage}</span>
				</div>
			{/if}

			<!-- Action row -->
			<div class="flex flex-wrap items-center gap-2 pt-1">
				{#if isRunning}
					<button
						type="button"
						class="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium rounded-lg border border-transparent bg-violet-600 text-white cursor-wait"
						disabled
					>
						<Icon name="lucide:loader" class="w-4 h-4 animate-spin" />
						Installing...
					</button>
					<button
						type="button"
						class="inline-flex items-center gap-2 px-3 py-2 text-sm font-medium rounded-lg border border-slate-300 dark:border-slate-600 text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-700 transition-colors"
						onclick={requestCancel}
					>
						<Icon name="lucide:x" class="w-4 h-4" />
						Cancel
					</button>
				{:else if status.installed}
					{#if status.needsUpdate && recipe?.autoInstallable}
						<button
							type="button"
							class="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium rounded-lg border border-transparent bg-amber-600 text-white hover:bg-amber-700 transition-colors"
							onclick={requestUpdate}
						>
							<Icon name="lucide:upload" class="w-4 h-4" />
							Update{status.requiredVersion ? ` → ${status.requiredVersion}` : ''}
						</button>
					{/if}
				{#if recipe?.autoInstallable && !skipUpdateCheck}
						{#if updateCheckState === 'idle'}
							<button
								type="button"
								class="inline-flex items-center gap-2 px-3 py-2 text-sm font-medium rounded-lg border border-slate-300 dark:border-slate-600 text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-700 transition-colors"
								onclick={checkForUpdates}
							>
								<Icon name="lucide:search" class="w-4 h-4" />
								Check for Updates
							</button>
						{:else if updateCheckState === 'checking'}
							<button
								type="button"
								class="inline-flex items-center gap-2 px-3 py-2 text-sm font-medium rounded-lg border border-slate-300 dark:border-slate-600 text-slate-500 dark:text-slate-500 cursor-wait"
								disabled
							>
								<Icon name="lucide:loader" class="w-4 h-4 animate-spin" />
								Checking...
							</button>
						{:else if updateCheckState === 'update-available'}
							<button
								type="button"
								class="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium rounded-lg border border-transparent bg-violet-600 text-white hover:bg-violet-700 transition-colors"
								onclick={requestUpdate}
							>
								<Icon name="lucide:upload" class="w-4 h-4" />
								Update{latestVersion ? ` → ${latestVersion}` : ''}
							</button>
						{:else if updateCheckState === 'up-to-date'}
							<span class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium bg-green-100 dark:bg-green-900/30 text-green-700 dark:text-green-400">
								<Icon name="lucide:circle-check" class="w-3.5 h-3.5" />
								Up to date
							</span>
							<button
								type="button"
								class="inline-flex items-center gap-1.5 px-2 py-1 text-xs font-medium rounded-lg text-slate-400 dark:text-slate-500 hover:text-slate-600 dark:hover:text-slate-300 transition-colors"
								onclick={checkForUpdates}
							>
								<Icon name="lucide:search" class="w-3 h-3" />
								Check again
							</button>
						{:else}
							<button
								type="button"
								class="inline-flex items-center gap-2 px-3 py-2 text-sm font-medium rounded-lg border border-amber-300 dark:border-amber-700/50 text-amber-700 dark:text-amber-400 hover:bg-amber-50 dark:hover:bg-amber-900/20 transition-colors"
								onclick={checkForUpdates}
							>
								<Icon name="lucide:search" class="w-4 h-4" />
								Check again
							</button>
						{/if}
					{/if}
					<button
						type="button"
						class="inline-flex items-center gap-2 px-3 py-2 text-sm font-medium rounded-lg border border-slate-300 dark:border-slate-600 text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-700 transition-colors"
						onclick={refresh}
					>
						<Icon name="lucide:refresh-cw" class="w-4 h-4" />
						Refresh
					</button>
				{:else if recipe?.autoInstallable}
					<button
						type="button"
						class="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium rounded-lg border border-transparent bg-violet-600 text-white hover:bg-violet-700 transition-colors disabled:cursor-not-allowed disabled:opacity-50"
						onclick={requestInstall}
						disabled={!installAllowed}
					>
						<Icon name="lucide:download" class="w-4 h-4" />
						Install
					</button>
					<button
						type="button"
						class="inline-flex items-center gap-2 px-3 py-2 text-sm font-medium rounded-lg border border-slate-300 dark:border-slate-600 text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-700 transition-colors"
						onclick={refresh}
					>
						<Icon name="lucide:refresh-cw" class="w-4 h-4" />
						Refresh
					</button>
				{:else}
					<button
						type="button"
						class="inline-flex items-center gap-2 px-3 py-2 text-sm font-medium rounded-lg border border-slate-300 dark:border-slate-600 text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-700 transition-colors"
						onclick={refresh}
					>
						<Icon name="lucide:refresh-cw" class="w-4 h-4" />
						Refresh
					</button>
				{/if}

				{#if recipe && recipe.manualInstructions.length > 0}
					<button
						type="button"
						class="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-lg text-slate-500 dark:text-slate-400 hover:text-violet-600 dark:hover:text-violet-400 transition-colors"
						onclick={() => (manualOpen = !manualOpen)}
					>
						<Icon name={manualOpen ? 'lucide:chevron-up' : 'lucide:chevron-down'} class="w-3.5 h-3.5" />
						Manual instructions
					</button>
				{/if}
			</div>

			{#if recipe && !recipe.autoInstallable && !status.installed && recipe.unavailableReason}
				<div class="flex items-start gap-2 p-3 rounded-lg bg-amber-50 dark:bg-amber-900/15 border border-amber-200 dark:border-amber-700/50">
					<Icon name="lucide:info" class="w-4 h-4 shrink-0 mt-0.5 text-amber-600 dark:text-amber-400" />
					<div class="text-xs text-amber-800 dark:text-amber-300 space-y-1">
						<p class="font-medium">Auto-install unavailable</p>
						<p class="text-amber-700 dark:text-amber-400">{recipe.unavailableReason}</p>
						{#if recipe.missingPrereqs.length > 0}
							<p class="text-amber-700 dark:text-amber-400">Missing prerequisite{recipe.missingPrereqs.length > 1 ? 's' : ''}: <span class="font-mono">{recipe.missingPrereqs.join(', ')}</span></p>
						{/if}
					</div>
				</div>
			{/if}

			{#if manualOpen && recipe && recipe.manualInstructions.length > 0}
				<div class="space-y-2.5 p-3 rounded-lg border border-slate-200 dark:border-slate-700/50 bg-slate-50 dark:bg-slate-800/60">
					{#each recipe.manualInstructions as instr, i (i)}
						<div class="space-y-1">
							<div class="flex items-center justify-between gap-2">
								<span class="text-xs font-semibold text-slate-700 dark:text-slate-300">{instr.label}</span>
								{#if instr.docs}
									<a
										href={instr.docs}
										target="_blank"
										rel="noopener noreferrer"
										class="inline-flex items-center gap-1 text-2xs text-violet-600 dark:text-violet-400 hover:underline"
									>
										<Icon name="lucide:external-link" class="w-3 h-3" />
										Docs
									</a>
								{/if}
							</div>
							<div class="relative group">
								<pre class="bg-slate-100 dark:bg-slate-950 text-slate-800 dark:text-slate-200 rounded-md px-3 py-2 text-2xs font-mono overflow-x-auto">{instr.command}</pre>
								<button
									type="button"
									class="absolute top-1.5 right-1.5 flex items-center p-1 rounded-md transition-colors {commandCopied ? 'bg-violet-600/80 text-white' : 'bg-slate-300/80 dark:bg-slate-700/80 text-slate-600 dark:text-slate-300 hover:bg-slate-400/80 dark:hover:bg-slate-600'}"
									onclick={() => copyToClipboard(instr.command)}
									title="Copy command"
									aria-label="Copy command"
								>
									<Icon name={commandCopied ? 'lucide:check' : 'lucide:copy'} class="w-3 h-3" />
								</button>
							</div>
						</div>
					{/each}
				</div>
			{/if}
		{/if}
	</div>
	{/if}
</div>

<Dialog
	bind:isOpen={confirmInstallOpen}
	onClose={() => (confirmInstallOpen = false)}
	type="info"
	title="Install {title}?"
	message={confirmMessage}
	confirmText="Install"
	cancelText="Cancel"
	onConfirm={doInstall}
/>

<Dialog
	bind:isOpen={confirmUpdateOpen}
	onClose={() => (confirmUpdateOpen = false)}
	type="info"
	title="Update {title}?"
	message={confirmMessage}
	confirmText="Update"
	cancelText="Cancel"
	onConfirm={doInstall}
/>

<Dialog
	bind:isOpen={confirmCancelOpen}
	onClose={() => (confirmCancelOpen = false)}
	type="warning"
	title="Cancel install?"
	message="This will terminate the running install process. Partial changes from the installer may remain on disk."
	confirmText="Cancel Install"
	cancelText="Keep Running"
	onConfirm={doCancel}
/>
