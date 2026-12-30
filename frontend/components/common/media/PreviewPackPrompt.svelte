<!--
  A preview that needs the preview pack, before it is installed: one line and
  a button to Settings → Agents → Install, where the pack is installed and managed.
  While it installs, the download's progress shows here too.
-->
<script lang="ts">
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import { getAttachmentIcon } from '$frontend/utils/file-icon-mappings';
	import { formatFileSize } from '$frontend/utils/format';
	import { previewPackState } from '$frontend/stores/features/preview-pack.svelte';
	import { openInstallSettings } from '$frontend/stores/ui/settings-modal.svelte';

	interface Props {
		fileName: string;
	}

	const { fileName }: Props = $props();

	const status = $derived(previewPackState.status);
	const installing = $derived(status.state === 'installing');
	const percent = $derived(
		status.totalBytes ? Math.min(100, Math.round((status.receivedBytes / status.totalBytes) * 100)) : null
	);
</script>

<div class="flex flex-col items-center justify-center h-full gap-3 p-8 text-center bg-white dark:bg-slate-900">
	<Icon name={getAttachmentIcon(fileName, '')} class="w-14 h-14" />
	<span class="text-sm font-semibold text-slate-900 dark:text-slate-100 break-all">{fileName}</span>
	{#if installing}
		<p class="m-0 text-xs text-slate-500 dark:text-slate-400">Installing the preview pack…</p>
		<div class="w-full max-w-xs flex flex-col items-center gap-2">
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
	{:else}
		<p class="m-0 text-xs text-slate-500 dark:text-slate-400">Previewing this needs the Preview Pack from Stack.</p>
		<button
			type="button"
			class="inline-flex items-center gap-1.5 h-8 px-3 rounded-lg bg-violet-600 hover:bg-violet-700 text-white text-xs font-medium transition-colors"
			onclick={() => openInstallSettings('preview-pack')}
		>
			<Icon name="lucide:package-open" class="w-3.5 h-3.5" />
			Open in Stack
		</button>
		{#if status.state === 'failed' && status.error}
			<p class="m-0 text-xs text-red-500 max-w-sm">{status.error}</p>
		{/if}
	{/if}
</div>
