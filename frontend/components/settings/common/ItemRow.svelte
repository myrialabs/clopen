<script lang="ts">
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import type { IconName } from '$shared/types/ui/icons';

	/**
	 * One row of a Settings list (Skills, Subagents): what it is, whether it's
	 * on, and nothing else. Clicking the row opens it; everything else about
	 * the item lives in its editor, so the list stays readable.
	 */
	interface Props {
		name: string;
		description?: string;
		/** Shown beside the name, e.g. the `/command` that runs it. */
		command?: string | null;
		/** A toggle when the item can be switched; omit for items that are always on. */
		enabled?: boolean;
		busy?: boolean;
		onToggle?: () => void;
		/** Short label in place of the toggle — the project an item comes with. */
		tag?: string;
		tagIcon?: IconName;
		tagTitle?: string;
		onOpen: () => void;
	}

	const { name, description = '', command = null, enabled, busy = false, onToggle, tag, tagIcon, tagTitle, onOpen }: Props = $props();
	const dimmed = $derived(enabled === false);
</script>

<div class="flex items-center gap-3 px-4 py-3">
	<button type="button" class="flex-1 min-w-0 text-left group" onclick={onOpen}>
		<span class="flex items-center gap-2 min-w-0">
			<span class="font-semibold truncate group-hover:text-violet-600 {dimmed ? 'text-slate-400' : 'text-slate-900 dark:text-slate-100'}">{name}</span>
			{#if command}
				<code class="text-[11px] text-violet-600 dark:text-violet-400 shrink-0">{command}</code>
			{/if}
		</span>
		{#if description}
			<span class="block text-xs text-slate-500 dark:text-slate-400 mt-0.5 truncate">{description}</span>
		{/if}
	</button>
	{#if onToggle && enabled !== undefined}
		<button
			type="button"
			role="switch"
			aria-checked={enabled}
			disabled={busy}
			onclick={onToggle}
			class="relative w-10 h-6 shrink-0 rounded-full transition-colors disabled:opacity-50 {enabled ? 'bg-violet-600' : 'bg-slate-300 dark:bg-slate-700'}"
			title={enabled ? 'Turn off' : 'Turn on'}
			aria-label={enabled ? 'Turn off' : 'Turn on'}
		>
			<span class="absolute top-0.5 left-0.5 w-5 h-5 bg-white rounded-full transition-transform {enabled ? 'translate-x-4' : ''}"></span>
		</button>
	{:else if tag}
		<span class="inline-flex items-center gap-1 max-w-40 shrink-0 text-[11px] px-2 py-0.5 rounded-full bg-slate-100 dark:bg-slate-800 text-slate-500" title={tagTitle}>
			{#if tagIcon}<Icon name={tagIcon} class="w-3 h-3 shrink-0" />{/if}
			<span class="truncate">{tag}</span>
		</span>
	{/if}
</div>
