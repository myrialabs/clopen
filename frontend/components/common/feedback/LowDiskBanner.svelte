<script lang="ts">
	/**
	 * "The disk is almost full."
	 *
	 * Same strip and grammar as UpdateBanner and MemorySetupBanner: one sentence,
	 * one action. The disk running out is otherwise silent until something fails
	 * — SQLite refusing a write, a checkpoint half-written — so this is shown
	 * everywhere, not only on the Storage page. Dismissing it holds until the
	 * level gets worse.
	 */
	import { slide } from 'svelte/transition';
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import { openSettingsModal } from '$frontend/stores/ui/settings-modal.svelte';
	import { diskStore, dismissDiskWarning, formatBytes } from '$frontend/stores/features/storage.svelte';

	const status = $derived(diskStore.status);
	const show = $derived(
		!!status &&
			status.level !== 'ok' &&
			!(diskStore.dismissedLevel === status.level || (diskStore.dismissedLevel === 'critical' && status.level === 'low'))
	);
</script>

{#if show && status}
	<div
		transition:slide={{ duration: 300 }}
		class="flex items-center justify-center gap-2 px-4 py-1.5 text-sm font-medium text-white
			{status.level === 'critical' ? 'bg-red-600' : 'bg-amber-600'}"
		role="status"
		aria-live="polite"
	>
		<Icon name="lucide:hard-drive" class="w-4 h-4" />
		<span>
			{status.level === 'critical' ? 'Disk almost full' : 'Disk space is running low'} · {formatBytes(status.freeBytes)} free
		</span>
		<button
			onclick={() => openSettingsModal('storage')}
			class="ml-1 px-2 py-0.5 text-xs font-semibold rounded bg-white/20 hover:bg-white/30 transition-colors"
		>
			Free up space
		</button>
		<button
			onclick={dismissDiskWarning}
			class="ml-1 px-1.5 py-0.5 text-xs rounded bg-white/10 hover:bg-white/20 transition-colors"
			title="Dismiss"
			aria-label="Dismiss"
		>
			<Icon name="lucide:x" class="w-3 h-3" />
		</button>
	</div>
{/if}
