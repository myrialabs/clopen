<script lang="ts">
	/**
	 * The one confirmation every storage cleanup uses: a title, what it is about,
	 * what it removes and keeps, and a button that names the action. Shared so
	 * the dialogs look the same — they used to mix a generic alert (with an
	 * error icon even for harmless actions) and hand-written ✓/✗ lines.
	 */
	import type { Snippet } from 'svelte';
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import Modal from '$frontend/components/common/overlay/Modal.svelte';
	import type { CleanupEffects } from './storage-copy';
	import EffectsList from './EffectsList.svelte';

	interface Props {
		isOpen: boolean;
		title: string;
		/** One line above the list: the chat, worktree or size it is about. */
		subject?: string | null;
		effects?: CleanupEffects | null;
		confirmText: string;
		/** Red for what can't be undone. */
		danger?: boolean;
		disabled?: boolean;
		busy?: boolean;
		onConfirm: () => void;
		/** Options above the list (selects, a checkbox). */
		options?: Snippet;
		/** Below the list (a count, a typed confirmation). */
		footnote?: Snippet;
	}

	let {
		isOpen = $bindable(), title, subject = null, effects = null, confirmText, danger = false,
		disabled = false, busy = false, onConfirm, options, footnote
	}: Props = $props();
</script>

<Modal bind:isOpen {title} size="sm" onClose={() => (isOpen = false)}>
	{#snippet children()}
		<div class="flex flex-col gap-4">
			{#if subject}
				<p class="text-sm font-medium text-slate-900 dark:text-slate-100 truncate">{subject}</p>
			{/if}
			{@render options?.()}
			{#if effects}
				<EffectsList {effects} />
			{/if}
			{@render footnote?.()}
		</div>
	{/snippet}
	{#snippet footer()}
		<div class="flex justify-end gap-2">
			<button
				type="button"
				onclick={() => (isOpen = false)}
				class="px-3 py-1.5 text-sm font-semibold rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
			>
				Cancel
			</button>
			<button
				type="button"
				disabled={disabled || busy}
				onclick={onConfirm}
				class="inline-flex items-center gap-1.5 px-3 py-1.5 text-sm font-semibold rounded-lg text-white cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed
				{danger ? 'bg-red-600 enabled:hover:bg-red-700' : 'bg-violet-600 enabled:hover:bg-violet-700'}"
			>
				{#if busy}<Icon name="lucide:loader-circle" class="w-3.5 h-3.5 animate-spin" />{/if}
				{confirmText}
			</button>
		</div>
	{/snippet}
</Modal>
