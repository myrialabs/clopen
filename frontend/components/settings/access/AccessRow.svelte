<script lang="ts">
	/**
	 * One line of the Sign-in tab. The row opens its dialog, and an arrow says
	 * so; beside a switch, where an arrow alone is easy to miss, it is spelled
	 * out ("Manage"). The switch stands apart behind a line, and only shows what
	 * is in force — it moves when `checked` does, not when it is clicked.
	 */
	import Icon from '../../common/display/Icon.svelte';

	interface Props {
		title: string;
		hint?: string;
		status?: string;
		tone?: 'plain' | 'attention';
		/** Leave out when there is nothing to open (yet). */
		onopen?: () => void;
		checked?: boolean;
		/** Names the arrow, e.g. "Manage". */
		action?: string;
		busy?: boolean;
		ontoggle?: () => void;
	}

	const { title, hint, status, tone = 'plain', onopen, checked, action, busy = false, ontoggle }: Props = $props();
</script>

<div class="flex items-center">
	<button type="button" onclick={onopen} disabled={!onopen} class="group transition-colors enabled:hover:bg-slate-50 dark:enabled:hover:bg-slate-900/60 flex-1 min-w-0 flex items-center gap-3 px-4 py-3 min-h-14 text-left">
		<span class="flex-1 min-w-0">
			<span class="block text-sm font-medium text-slate-900 dark:text-slate-100">{title}</span>
			{#if hint}<span class="block text-xs text-slate-500 dark:text-slate-400 mt-0.5">{hint}</span>{/if}
		</span>
		{#if status}
			<span class="shrink-0 text-xs {tone === 'attention' ? 'text-amber-600 dark:text-amber-400 font-medium' : 'text-slate-500 dark:text-slate-400'}">{status}</span>
		{/if}
		{#if onopen && (action || !ontoggle)}
			<span class="shrink-0 inline-flex items-center gap-0.5 text-xs font-semibold text-violet-600 dark:text-violet-400 group-hover:underline">
				{action ?? ''}
				<Icon name="lucide:chevron-right" class="w-4 h-4 {action ? '' : 'text-slate-400'}" />
			</span>
		{/if}
	</button>
	{#if ontoggle && checked !== undefined}
		{#if action}<span class="w-px h-6 mr-4 shrink-0 bg-slate-200 dark:bg-slate-700"></span>{/if}
		<button
			type="button"
			role="switch"
			aria-checked={checked}
			aria-label={title}
			title={checked ? 'Turn off' : 'Turn on'}
			disabled={busy}
			onclick={ontoggle}
			class="relative w-10 h-6 mr-4 shrink-0 rounded-full transition-colors disabled:opacity-50 {checked ? 'bg-violet-600' : 'bg-slate-300 dark:bg-slate-700'}"
		>
			<span class="absolute top-0.5 left-0.5 w-5 h-5 bg-white rounded-full transition-transform {checked ? 'translate-x-4' : ''}"></span>
		</button>
	{/if}
</div>
