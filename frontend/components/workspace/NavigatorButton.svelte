<!--
  A button in the sidebar's footer: the icon over its name, like the panels of a
  phone, or the icon alone when the sidebar is narrow.
-->
<script lang="ts">
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import type { IconName } from '$shared/types/ui/icons';

	interface Props {
		label: string;
		icon: IconName;
		collapsed?: boolean;
		/** Its menu is open. */
		expanded?: boolean;
		/** Something behind it is running. */
		busy?: boolean;
		/** Tooltip, where it says more than the name. */
		title?: string;
		onClick: () => void;
	}

	const { label, icon, collapsed = false, expanded, busy = false, title, onClick }: Props = $props();
</script>

<button
	type="button"
	class="flex flex-col items-center justify-center gap-1 border-none rounded-lg cursor-pointer transition-colors hover:bg-violet-500/10 hover:text-slate-900 dark:hover:text-slate-100
		{collapsed ? 'w-9 h-9' : 'w-full min-w-0 py-1.5'}
		{expanded ? 'bg-violet-500/10 text-slate-900 dark:text-slate-100' : 'bg-transparent text-slate-500 dark:text-slate-400'}"
	onclick={onClick}
	aria-label={label}
	aria-expanded={expanded}
	title={title ?? label}
>
	<span class="relative">
		<Icon name={icon} class="w-5 h-5" />
		{#if busy}
			<span class="absolute -top-0.5 -right-1 w-2 h-2 rounded-full bg-green-500 border border-white dark:border-slate-900"></span>
		{/if}
	</span>
	{#if !collapsed}<span class="max-w-full truncate text-2xs font-medium leading-none">{label}</span>{/if}
</button>
