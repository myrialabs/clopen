<!--
  The preview pack in Settings → Agents → Install: File Viewer's less common renderers
  (CAD, 3D, draw.io, BPMN, e-books, e-mail, maps, signatures…), installed on
  the server on demand. A preview that needs it links here.
-->
<script lang="ts">
	import { onMount, tick } from 'svelte';
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import Dialog from '$frontend/components/common/overlay/Dialog.svelte';
	import { formatFileSize } from '$frontend/utils/format';
	import {
		installPreviewPack,
		loadPreviewPackStatus,
		previewPackState,
		removePreviewPack
	} from '$frontend/stores/features/preview-pack.svelte';
	import { settingsModalState } from '$frontend/stores/ui/settings-modal.svelte';

	const status = $derived(previewPackState.status);
	const installing = $derived(status.state === 'installing');
	const percent = $derived(
		status.totalBytes ? Math.min(100, Math.round((status.receivedBytes / status.totalBytes) * 100)) : null
	);

	let card = $state<HTMLDivElement | null>(null);
	let expanded = $state(false);
	let confirmInstallOpen = $state(false);
	let confirmRemoveOpen = $state(false);

	onMount(() => {
		void loadPreviewPackStatus();
	});

	// Opened from a preview that needs the pack: show this entry.
	$effect(() => {
		if (settingsModalState.installFocus !== 'preview-pack' || !card) return;
		settingsModalState.installFocus = null;
		expanded = true;
		void tick().then(() => card?.scrollIntoView({ block: 'center', behavior: 'smooth' }));
	});
</script>

<div bind:this={card} class="rounded-xl border border-slate-200 dark:border-slate-700/50 bg-white dark:bg-slate-800/50 overflow-hidden">
	<button
		type="button"
		class="w-full flex items-center justify-between gap-3 px-4 py-3 text-left transition-colors hover:bg-slate-50 dark:hover:bg-slate-800/80"
		onclick={() => (expanded = !expanded)}
		aria-expanded={expanded}
	>
		<div class="flex items-center gap-3 min-w-0">
			<Icon name="lucide:package-open" class="shrink-0 w-5 h-5 text-violet-500" />
			<div class="min-w-0">
				<h3 class="font-semibold text-slate-900 dark:text-slate-100 truncate">Preview Pack</h3>
				<p class="text-xs text-slate-500 dark:text-slate-400 truncate">Used by clopen to preview CAD, 3D, draw.io, BPMN, e-books and more.</p>
			</div>
		</div>

		<div class="flex items-center gap-2 shrink-0">
			{#if !previewPackState.loaded}
				<span class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium bg-slate-100 dark:bg-slate-700 text-slate-500 dark:text-slate-400">
					<Icon name="lucide:loader" class="w-3 h-3 animate-spin" />
					Checking...
				</span>
			{:else if installing}
				<span class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium bg-violet-100 dark:bg-violet-900/30 text-violet-700 dark:text-violet-300">
					<Icon name="lucide:loader" class="w-3 h-3 animate-spin" />
					Installing{percent !== null ? ` ${percent}%` : '...'}
				</span>
			{:else if status.state === 'installed' || status.state === 'bundled'}
				<span class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium bg-green-100 dark:bg-green-900/30 text-green-700 dark:text-green-400">
					<span class="w-1.5 h-1.5 rounded-full bg-green-500"></span>
					{status.state === 'bundled' ? 'Included' : 'Installed'}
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
			{#if status.state === 'bundled'}
				<p class="m-0 text-sm text-slate-600 dark:text-slate-300">This build carries every renderer itself; there is nothing to install.</p>
			{:else}
				{#if status.version}
					<div class="flex items-center gap-2 text-sm text-slate-600 dark:text-slate-300">
						<Icon name="lucide:tag" class="w-4 h-4 text-slate-400" />
						<span>Version: <span class="font-mono font-medium text-slate-900 dark:text-slate-100">{status.version}</span></span>
					</div>
				{/if}
				{#if status.location}
					<div class="flex items-center gap-2 text-xs text-slate-500 dark:text-slate-400">
						<Icon name="lucide:folder" class="w-3.5 h-3.5 shrink-0" />
						<span class="font-mono truncate">{status.location}</span>
					</div>
				{/if}

				{#if installing}
					<div class="space-y-1.5">
						<div class="h-1.5 w-full rounded-full bg-slate-200 dark:bg-slate-700 overflow-hidden">
							{#if percent !== null}
								<div class="h-full bg-violet-600 transition-all duration-150" style="width: {percent}%"></div>
							{:else}
								<div class="h-full w-1/3 bg-violet-600 animate-pulse"></div>
							{/if}
						</div>
						<span class="text-xs text-slate-500 dark:text-slate-400">
							{formatFileSize(status.receivedBytes)}{status.totalBytes ? ` / ${formatFileSize(status.totalBytes)}` : ''}
						</span>
					</div>
				{/if}

				{#if status.state === 'failed' && status.error}
					<div class="flex items-start gap-2 p-3 rounded-lg bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800/50">
						<Icon name="lucide:circle-alert" class="w-4 h-4 shrink-0 mt-0.5 text-red-600 dark:text-red-400" />
						<span class="text-xs text-red-700 dark:text-red-300">{status.error}</span>
					</div>
				{/if}

				<div class="flex flex-wrap items-center gap-2 pt-1">
					{#if installing}
						<button
							type="button"
							class="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium rounded-lg border border-transparent bg-violet-600 text-white cursor-wait"
							disabled
						>
							<Icon name="lucide:loader" class="w-4 h-4 animate-spin" />
							Installing...
						</button>
					{:else if status.state === 'installed'}
						<button
							type="button"
							class="inline-flex items-center gap-2 px-3 py-2 text-sm font-medium rounded-lg border border-slate-300 dark:border-slate-600 text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-700 transition-colors"
							onclick={() => (confirmRemoveOpen = true)}
						>
							<Icon name="lucide:trash-2" class="w-4 h-4" />
							Remove
						</button>
					{:else}
						<button
							type="button"
							class="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium rounded-lg border border-transparent bg-violet-600 text-white hover:bg-violet-700 transition-colors"
							onclick={() => (confirmInstallOpen = true)}
						>
							<Icon name="lucide:download" class="w-4 h-4" />
							{status.state === 'failed' ? 'Try again' : 'Install'}
						</button>
					{/if}
				</div>
			{/if}
		</div>
	{/if}
</div>

<Dialog
	bind:isOpen={confirmInstallOpen}
	onClose={() => (confirmInstallOpen = false)}
	type="info"
	title="Install Preview Pack?"
	message={`Clopen will download @myrialabs/clopen-preview-pack@${status.version} from npm, check its checksum and unpack it on the server.`}
	confirmText="Install"
	cancelText="Cancel"
	onConfirm={() => void installPreviewPack()}
/>

<Dialog
	bind:isOpen={confirmRemoveOpen}
	onClose={() => (confirmRemoveOpen = false)}
	type="warning"
	title="Remove Preview Pack?"
	message="Formats it carries stop previewing until it is installed again."
	confirmText="Remove"
	cancelText="Cancel"
	onConfirm={() => void removePreviewPack()}
/>
