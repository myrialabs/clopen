<script lang="ts">
	/**
	 * The strip above the app for updates. Shown on every tab and device,
	 * because the update it describes runs on the server (backend/update/run.ts):
	 * an update waiting for chats, counting down, or one that did not finish
	 * looks the same wherever Clopen is open.
	 */
	import {
		updateState, dismissUpdate, checkForUpdate, openWhatsNew, releasesBetween, startUpdate, cancelUpdate,
		canRestartHere, chatsSummary
	} from '$frontend/stores/ui/update.svelte';
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import { slide } from 'svelte/transition';

	const run = $derived(updateState.run);
	const waiting = $derived(run.phase === 'waiting');
	const countingDown = $derived(run.phase === 'countdown');
	const failed = $derived(run.phase === 'failed');

	const showBanner = $derived(
		waiting ||
		countingDown ||
		failed ||
		updateState.pendingRestart ||
		(!updateState.dismissed && (updateState.updateAvailable || !!updateState.error))
	);

	const releasesBehind = $derived(
		updateState.releaseNotes && updateState.currentVersion && updateState.latestVersion
			? releasesBetween(updateState.releaseNotes, updateState.currentVersion, updateState.latestVersion).length
			: 0
	);

	const readiness = $derived(updateState.restartReadiness);
	const canRestart = $derived(canRestartHere(readiness));

	let now = $state(Date.now());
	$effect(() => {
		if (!updateState.countdownEndsAt) return;
		const timer = setInterval(() => { now = Date.now(); }, 250);
		return () => clearInterval(timer);
	});
	const countdownSeconds = $derived(
		updateState.countdownEndsAt ? Math.max(0, Math.ceil((updateState.countdownEndsAt - now) / 1000)) : 0
	);

	// Straight to the update when nothing is replying or running — it would
	// not wait, and the banner has room for no warning. Otherwise (or when the
	// restart is left to the user) the dialog, which says what the update waits
	// for, what it stops, and how to finish.
	function finishUpdate() {
		if (canRestart && !readiness?.activeChats && !readiness?.activeTerminals) {
			void startUpdate();
			return;
		}
		openWhatsNew();
	}

	const tone = $derived(
		failed || (updateState.error && !waiting && !countingDown && !updateState.pendingRestart)
			? 'bg-red-600'
			: waiting || countingDown
				? 'bg-violet-600'
				: updateState.pendingRestart
					? 'bg-emerald-600'
					: 'bg-violet-600'
	);
</script>

{#snippet action(label: string, onclick: () => void, strong = true)}
	<button
		type="button"
		{onclick}
		disabled={updateState.requesting}
		class="shrink-0 px-2 py-0.5 text-xs font-semibold rounded transition-colors disabled:opacity-60 {strong ? 'bg-white/20 hover:bg-white/30' : 'bg-white/10 hover:bg-white/20'}"
	>
		{label}
	</button>
{/snippet}

{#if showBanner}
	<div
		transition:slide={{ duration: 300 }}
		class="flex items-center justify-center gap-2 px-4 py-1.5 text-sm font-medium text-white {tone}"
		role="status"
		aria-live="polite"
	>
		{#if failed}
			<Icon name="lucide:package-x" class="w-4 h-4 shrink-0" />
			<span class="truncate">The update to v{run.toVersion} didn't finish</span>
			{@render action('Details', openWhatsNew)}
		{:else if countingDown}
			<Icon name="lucide:timer" class="w-4 h-4 shrink-0" />
			<span class="truncate tabular-nums">Updating to v{run.toVersion} in {countdownSeconds}s</span>
			{@render action('Not now', cancelUpdate, false)}
			{@render action('Update now', () => startUpdate({ now: true }))}
		{:else if waiting}
			<Icon name="lucide:loader-circle" class="w-4 h-4 shrink-0 animate-spin" />
			<span class="truncate">
				v{run.toVersion} is waiting
				<span class="hidden sm:inline opacity-80 font-normal">· {chatsSummary(run.activeChats)}</span>
			</span>
			{@render action('Details', openWhatsNew, false)}
			{@render action('Update now', () => startUpdate({ now: true }))}
		{:else if updateState.pendingRestart}
			<Icon name="lucide:package-check" class="w-4 h-4 shrink-0" />
			<span class="truncate">v{updateState.latestVersion} is installed — restart Clopen to finish</span>
			{@render action(canRestart ? 'Restart now' : 'How to finish', finishUpdate)}
		{:else if updateState.error}
			<Icon name="lucide:package-x" class="w-4 h-4 shrink-0" />
			<span class="truncate">{updateState.errorType === 'check' ? 'Unable to check for updates' : updateState.error}</span>
			{#if updateState.errorType === 'check'}
				{@render action('Check again', checkForUpdate)}
			{/if}
			<button
				type="button"
				onclick={dismissUpdate}
				class="ml-1 shrink-0 px-1.5 py-0.5 text-xs rounded bg-white/10 hover:bg-white/20 transition-colors"
				title="Dismiss"
				aria-label="Dismiss"
			>
				<Icon name="lucide:x" class="w-3 h-3" />
			</button>
		{:else}
			<Icon name="lucide:sparkles" class="w-4 h-4 shrink-0" />
			<span class="truncate">
				Clopen v{updateState.latestVersion} is available
				<span class="hidden sm:inline opacity-70 font-normal">
					· {releasesBehind > 1 ? `${releasesBehind} releases since` : 'you have'} v{updateState.currentVersion}
				</span>
			</span>
			{@render action("What's new", openWhatsNew, false)}
			{#if !updateState.installBlocker}
				{@render action('Update', finishUpdate)}
			{/if}
			<button
				type="button"
				onclick={dismissUpdate}
				class="ml-1 shrink-0 px-1.5 py-0.5 text-xs rounded bg-white/10 hover:bg-white/20 transition-colors"
				title="Dismiss"
				aria-label="Dismiss"
			>
				<Icon name="lucide:x" class="w-3 h-3" />
			</button>
		{/if}
	</div>
{/if}
