<script lang="ts">
	/**
	 * One dialog for every moment of an update.
	 *
	 * Before: what the user would get — every release between the installed
	 * version and the latest, not just the newest three, so skipping versions
	 * does not hide what landed in them — and one button that installs and
	 * restarts (backend/update/run.ts). While the update waits for chats to
	 * finish, or counts down, it says so and offers to go now or not at all.
	 * When a version is already installed and only needs a restart: Restart now
	 * when the server can restart itself (backend/update/restart.ts), the
	 * terminal steps when it cannot — with the reason, since "restart by hand"
	 * for no stated reason reads like a bug. Opened while already up to date
	 * (the command palette), it shows the latest few releases.
	 *
	 * The progress of the update itself is not here: every tab moves to the
	 * update page while the files are replaced (backend/update/page.ts).
	 *
	 * The support strip sits in the footer, outside the scrolling notes, folded
	 * to one line so the dialog stays about the update.
	 */
	import Modal from '../overlay/Modal.svelte';
	import Icon from '../display/Icon.svelte';
	import ReleaseNotesList from './ReleaseNotesList.svelte';
	import SupportPanel from '../support/SupportPanel.svelte';
	import {
		updateState, dismissWhatsNew, refetchReleaseNotes, releasesBetween, startUpdate, cancelUpdate,
		dismissUpdateFailure, canRestartHere, chatsSummary, terminalsSummary
	} from '$frontend/stores/ui/update.svelte';
	import { REPOSITORY_URL } from '$shared/constants/support';
	import { compareVersions } from '$shared/utils/semver';

	const RECENT_COUNT = 3;

	const run = $derived(updateState.run);
	const failed = $derived(run.phase === 'failed');
	const waiting = $derived(run.phase === 'waiting');
	const countingDown = $derived(run.phase === 'countdown');
	const installed = $derived(updateState.pendingRestart);
	const available = $derived(!installed && updateState.updateAvailable);
	const fromVersion = $derived(installed ? (updateState.pendingVersions?.from ?? updateState.currentVersion) : available ? updateState.currentVersion : '');
	const toVersion = $derived(
		run.toVersion && run.phase !== 'idle'
			? run.toVersion
			: installed ? (updateState.pendingVersions?.to ?? updateState.latestVersion) : available ? updateState.latestVersion : updateState.currentVersion
	);
	const releases = $derived.by(() => {
		const all = updateState.releaseNotes ?? [];
		if (fromVersion && toVersion) return releasesBetween(all, fromVersion, toVersion);
		// Up to date: the installed release and the ones before it.
		const upTo = toVersion ? all.filter(release => compareVersions(release.version, toVersion) <= 0) : all;
		return upTo.slice(0, RECENT_COUNT);
	});
	const changeCount = $derived(releases.reduce((total, release) => total + release.changes.length, 0));
	const summary = $derived(
		[
			fromVersion && toVersion ? `v${fromVersion} → v${toVersion}` : toVersion ? `You have v${toVersion}, the latest` : '',
			releases.length > 1 ? `${releases.length} releases` : '',
			changeCount ? `${changeCount} ${changeCount === 1 ? 'change' : 'changes'}` : ''
		].filter(Boolean).join(' · ')
	);
	const requestFailed = $derived(updateState.errorType === 'update' && !!updateState.error);

	const readiness = $derived(updateState.restartReadiness);
	const canRestart = $derived(canRestartHere(readiness));
	const chatsNote = $derived(chatsSummary(waiting ? run.activeChats : (readiness?.activeChats ?? 0)));
	const terminalsNote = $derived(terminalsSummary(readiness?.activeTerminals ?? 0));

	let now = $state(Date.now());
	$effect(() => {
		if (!updateState.countdownEndsAt) return;
		const timer = setInterval(() => { now = Date.now(); }, 250);
		return () => clearInterval(timer);
	});
	const countdownSeconds = $derived(
		updateState.countdownEndsAt ? Math.max(0, Math.ceil((updateState.countdownEndsAt - now) / 1000)) : 0
	);

	/** Why the manual steps are shown instead of Restart now, when that is worth saying. */
	const manualReason = $derived.by(() => {
		switch (readiness?.blocker) {
			case 'launcher-changed':
				return 'This update changes the clopen command itself, so it has to be restarted from its terminal.';
			case 'bun-outdated':
				return updateState.container
					? `This version needs Bun ${readiness.requiredBun}; you have ${readiness.runningBun}. Pull the newer Clopen image.`
					: `This version needs Bun ${readiness.requiredBun}; you have ${readiness.runningBun}. Run bun upgrade first.`;
			default:
				return '';
		}
	});

	const tone = $derived(
		failed
			? { icon: 'lucide:circle-alert' as const, tile: 'bg-amber-500/15 text-amber-600 dark:text-amber-400' }
			: installed
				? { icon: 'lucide:package-check' as const, tile: 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400' }
				: { icon: 'lucide:sparkles' as const, tile: 'bg-violet-500/15 text-violet-600 dark:text-violet-400' }
	);
	const title = $derived(
		failed
			? "The update didn't finish"
			: installed
				? `v${toVersion} is installed`
				: available || waiting || countingDown
					? `Clopen v${toVersion} is available`
					: "What's new in Clopen"
	);

	function closeFailure() {
		void dismissUpdateFailure();
		dismissWhatsNew();
	}
</script>

{#snippet code(text: string)}<code class="px-1 py-0.5 rounded bg-white/70 dark:bg-slate-800 font-mono text-xs">{text}</code>{/snippet}

{#snippet notice(icon: 'lucide:triangle-alert' | 'lucide:info', text: string, warn: boolean)}
	<p class="mt-2 flex items-start gap-1.5 text-xs {warn ? 'text-amber-700 dark:text-amber-400' : 'text-slate-600 dark:text-slate-400'}">
		<Icon name={icon} class="w-3.5 h-3.5 shrink-0 mt-px" />
		<span>{text}</span>
	</p>
{/snippet}

<Modal
	bind:isOpen={updateState.showWhatsNewModal}
	onClose={dismissWhatsNew}
	bare
	mobileFullscreen
	ariaLabelledBy="whats-new-title"
	className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 shadow-2xl w-full max-w-[95vw] md:max-w-xl max-h-[calc(100dvh-2rem)] flex flex-col overflow-hidden"
>
	<header class="flex items-start gap-3 px-5 pt-5 pb-4 border-b border-slate-200 dark:border-slate-800">
		<div class="flex items-center justify-center w-10 h-10 rounded-lg shrink-0 {tone.tile}">
			<Icon name={tone.icon} class="w-5 h-5" />
		</div>
		<div class="flex-1 min-w-0">
			<h2 id="whats-new-title" class="text-base font-bold text-slate-900 dark:text-slate-100">{title}</h2>
			{#if summary}
				<p class="mt-0.5 text-xs text-slate-500 dark:text-slate-400">{summary}</p>
			{/if}
		</div>
		<button
			type="button"
			onclick={dismissWhatsNew}
			class="p-1.5 -mr-1.5 -mt-1 rounded-lg text-slate-500 hover:text-slate-900 dark:hover:text-slate-100 hover:bg-violet-500/10 transition-colors cursor-pointer"
			title="Close"
			aria-label="Close"
		>
			<Icon name="lucide:x" class="w-4 h-4" />
		</button>
	</header>

	<div class="flex-1 min-h-32 overflow-y-auto px-5 py-4">
		{#if failed}
			<div class="mb-4 px-3.5 py-3 rounded-lg bg-amber-500/10 border border-amber-500/20">
				<div class="text-sm font-semibold text-amber-800 dark:text-amber-300">Clopen is still running v{run.fromVersion}</div>
				{#if run.error}
					<p class="mt-1 text-sm text-slate-700 dark:text-slate-300 break-words">{run.error}</p>
				{/if}
				<p class="mt-1 text-xs text-slate-500 dark:text-slate-400">Nothing was lost. Try again, or update from the terminal with {@render code('clopen update')}.</p>
			</div>
		{:else if waiting}
			<div class="mb-4 px-3.5 py-3 rounded-lg bg-violet-500/10 border border-violet-500/20" role="status">
				<div class="flex items-center gap-2 text-sm font-semibold text-violet-800 dark:text-violet-300">
					<Icon name="lucide:loader-circle" class="w-4 h-4 animate-spin shrink-0" />
					Waiting — {chatsNote}
				</div>
				<p class="mt-1 text-sm text-slate-700 dark:text-slate-300">
					Clopen updates to v{toVersion} as soon as {run.activeChats === 1 ? 'it finishes' : 'they finish'}. Keep working meanwhile.
				</p>
				{#if terminalsNote}
					{@render notice('lucide:triangle-alert', `${terminalsNote}. Updating stops ${(readiness?.activeTerminals ?? 0) === 1 ? 'it' : 'them'}.`, true)}
				{/if}
			</div>
		{:else if countingDown}
			<div class="mb-4 px-3.5 py-3 rounded-lg bg-violet-500/10 border border-violet-500/20" role="status">
				<div class="text-sm font-semibold text-violet-800 dark:text-violet-300 tabular-nums">Updating to v{toVersion} in {countdownSeconds}s</div>
				<p class="mt-1 text-sm text-slate-700 dark:text-slate-300">Every open tab shows the progress and comes back by itself.</p>
				{#if terminalsNote}
					{@render notice('lucide:triangle-alert', `${terminalsNote}. Updating stops ${(readiness?.activeTerminals ?? 0) === 1 ? 'it' : 'them'}.`, true)}
				{/if}
			</div>
		{:else if installed}
			<div class="mb-4 px-3.5 py-3 rounded-lg bg-emerald-500/10 border border-emerald-500/20">
				{#if !updateState.restartReadinessChecked}
					<div class="flex items-center gap-2 text-sm font-semibold text-emerald-800 dark:text-emerald-300">
						<Icon name="lucide:loader-circle" class="w-4 h-4 animate-spin" />
						Restart Clopen to finish
					</div>
					<p class="mt-1 text-sm text-slate-700 dark:text-slate-300">Checking whether Clopen can restart itself…</p>
				{:else if canRestart}
					<div class="text-sm font-semibold text-emerald-800 dark:text-emerald-300">Restart Clopen to finish</div>
					<p class="mt-1 text-sm text-slate-700 dark:text-slate-300">It takes a few seconds. Every open tab shows the progress and comes back by itself.</p>
					{#if chatsNote}
						{@render notice('lucide:info', `${chatsNote}. Clopen waits for ${readiness?.activeChats === 1 ? 'it' : 'them'} to finish first.`, false)}
					{/if}
					{#if terminalsNote}
						{@render notice('lucide:triangle-alert', `${terminalsNote}. Restarting stops ${(readiness?.activeTerminals ?? 0) === 1 ? 'it' : 'them'}.`, true)}
					{/if}
				{:else}
					<div class="text-sm font-semibold text-emerald-800 dark:text-emerald-300">Restart Clopen to finish</div>
					{#if manualReason}
						<p class="mt-1 text-sm text-slate-700 dark:text-slate-300">{manualReason}</p>
					{/if}
					<p class="mt-1 text-sm text-slate-700 dark:text-slate-300">
						{#if readiness?.blocker === 'bun-outdated' && !updateState.container}Run {@render code('bun upgrade')}, then in{:else}In{/if}
						the terminal where you ran {@render code('clopen')},
						press <kbd class="px-1 py-0.5 rounded border border-slate-300 dark:border-slate-600 bg-white/70 dark:bg-slate-800 font-mono text-xs">Ctrl+C</kbd>
						and run {@render code('clopen')} again. This tab reloads by itself once the new version is running.
					</p>
					<p class="mt-1 text-xs text-slate-500 dark:text-slate-400">Use the terminal Clopen was started from, not a terminal inside Clopen.</p>
				{/if}
			</div>
		{/if}

		{#if updateState.releaseNotesLoading && !releases.length}
			<div class="flex items-center gap-2 text-sm text-slate-500">
				<Icon name="lucide:loader-circle" class="w-4 h-4 animate-spin" />
				Loading release notes…
			</div>
		{:else if releases.length}
			<ReleaseNotesList {releases} />
		{:else if updateState.releaseNotesError}
			<div class="flex items-center justify-between gap-3 text-sm">
				<span class="text-red-600 dark:text-red-400">Could not load the release notes.</span>
				<button
					type="button"
					onclick={refetchReleaseNotes}
					class="inline-flex items-center gap-1.5 text-xs font-semibold text-violet-600 dark:text-violet-400 hover:underline cursor-pointer"
				>
					<Icon name="lucide:refresh-cw" class="w-3.5 h-3.5" />
					Retry
				</button>
			</div>
		{:else}
			<p class="text-sm text-slate-500">
				{toVersion ? `The notes for v${toVersion} are not on GitHub yet.` : 'No release notes to show.'}
				<a href="{REPOSITORY_URL}/releases" target="_blank" rel="noopener noreferrer" class="text-violet-600 dark:text-violet-400 hover:underline">See all releases</a>
			</p>
		{/if}
	</div>

	<footer class="px-5 pt-3 pb-5 border-t border-slate-200 dark:border-slate-800 bg-slate-50/80 dark:bg-slate-800/30">
		<SupportPanel compact />

		{#if requestFailed}
			<p class="mt-3 flex items-start gap-1.5 text-xs text-red-600 dark:text-red-400">
				<Icon name="lucide:circle-alert" class="w-3.5 h-3.5 shrink-0 mt-px" />
				<span class="min-w-0 break-words">{updateState.error}</span>
			</p>
		{/if}
		{#if available && run.phase === 'idle'}
			{#if updateState.installBlocker}
				{@render notice('lucide:info', updateState.installBlocker, true)}
			{:else if readiness?.blocker === 'launcher-changed'}
				{@render notice('lucide:info', 'This update changes the clopen command itself: after installing, restart Clopen from its terminal.', false)}
			{:else if readiness?.blocker === 'bun-outdated'}
				{@render notice('lucide:triangle-alert', `v${toVersion} needs Bun ${readiness.requiredBun}; you have ${readiness.runningBun}. ${updateState.container ? 'Pull the newer Clopen image instead.' : 'Run bun upgrade before restarting.'}`, true)}
			{:else if canRestart}
				{#if chatsNote}
					{@render notice('lucide:info', `${chatsNote}. Clopen updates once ${readiness?.activeChats === 1 ? 'it finishes' : 'they finish'}.`, false)}
				{/if}
				{#if terminalsNote}
					{@render notice('lucide:triangle-alert', `${terminalsNote}. Updating stops ${(readiness?.activeTerminals ?? 0) === 1 ? 'it' : 'them'}.`, true)}
				{/if}
			{/if}
		{/if}

		<div class="flex flex-wrap justify-end gap-2 mt-4">
			{#if failed}
				<button
					type="button"
					onclick={closeFailure}
					class="px-4 py-2 text-sm font-semibold rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
				>
					Close
				</button>
				<button
					type="button"
					onclick={() => startUpdate()}
					disabled={updateState.requesting}
					class="inline-flex items-center gap-1.5 px-4 py-2 text-sm font-semibold rounded-lg bg-violet-600 enabled:hover:bg-violet-700 text-white transition-colors cursor-pointer disabled:opacity-70 disabled:cursor-default"
				>
					<Icon name="lucide:refresh-cw" class="w-4 h-4" />
					Try again
				</button>
			{:else if waiting || countingDown}
				<button
					type="button"
					onclick={cancelUpdate}
					disabled={updateState.requesting}
					class="px-4 py-2 text-sm font-semibold rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 enabled:hover:bg-slate-100 dark:enabled:hover:bg-slate-800 transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-default"
				>
					{countingDown ? 'Not now' : 'Cancel'}
				</button>
				<button
					type="button"
					onclick={() => startUpdate({ now: true })}
					disabled={updateState.requesting}
					class="inline-flex items-center gap-1.5 px-4 py-2 text-sm font-semibold rounded-lg bg-violet-600 enabled:hover:bg-violet-700 text-white transition-colors cursor-pointer disabled:opacity-70 disabled:cursor-default"
				>
					<Icon name="lucide:zap" class="w-4 h-4" />
					Update now
				</button>
			{:else if installed && canRestart}
				<button
					type="button"
					onclick={dismissWhatsNew}
					class="px-4 py-2 text-sm font-semibold rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
				>
					Later
				</button>
				<button
					type="button"
					onclick={() => startUpdate()}
					disabled={updateState.requesting}
					class="inline-flex items-center gap-1.5 px-4 py-2 text-sm font-semibold rounded-lg bg-emerald-600 enabled:hover:bg-emerald-700 text-white transition-colors cursor-pointer disabled:opacity-70 disabled:cursor-default"
				>
					<Icon name={updateState.requesting ? 'lucide:loader-circle' : 'lucide:rotate-cw'} class="w-4 h-4 {updateState.requesting ? 'animate-spin' : ''}" />
					Restart now
				</button>
			{:else if !available}
				<button
					type="button"
					onclick={dismissWhatsNew}
					class="px-4 py-2 text-sm font-semibold rounded-lg bg-violet-600 hover:bg-violet-700 text-white transition-colors cursor-pointer"
				>
					Done
				</button>
			{:else}
				<button
					type="button"
					onclick={dismissWhatsNew}
					class="px-4 py-2 text-sm font-semibold rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
				>
					Later
				</button>
				<button
					type="button"
					onclick={() => startUpdate()}
					disabled={updateState.requesting || !!updateState.installBlocker}
					class="inline-flex items-center gap-1.5 px-4 py-2 text-sm font-semibold rounded-lg bg-violet-600 enabled:hover:bg-violet-700 text-white transition-colors cursor-pointer disabled:opacity-70 disabled:cursor-default"
				>
					<Icon name={updateState.requesting ? 'lucide:loader-circle' : 'lucide:download'} class="w-4 h-4 {updateState.requesting ? 'animate-spin' : ''}" />
					{requestFailed ? 'Try again' : canRestart ? 'Update & restart' : 'Update now'}
				</button>
			{/if}
		</div>
	</footer>
</Modal>
