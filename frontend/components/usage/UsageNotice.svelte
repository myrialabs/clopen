<!--
  A notice on a usage card: an icon, the message, and an optional action shown
  as a real button beside it (below it when the card is narrow). `detail`
  goes on its own line under the message.
-->

<script lang="ts">
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import type { IconName } from '$shared/types/ui/icons';

	interface Props {
		tone: 'info' | 'warn' | 'error';
		message: string;
		detail?: string | null;
		action?: { label: string; icon?: IconName; onclick: () => void } | null;
		size?: 'sm' | 'md';
	}

	const { tone, message, detail = null, action = null, size = 'md' }: Props = $props();

	const styles: Record<Props['tone'], { box: string; icon: string; text: string; button: string; name: IconName }> = {
		info: {
			box: 'bg-slate-50 dark:bg-slate-800/60 border-slate-200 dark:border-slate-700/50',
			icon: 'text-slate-400',
			text: 'text-slate-600 dark:text-slate-300',
			button: 'bg-violet-600 hover:bg-violet-700 text-white',
			name: 'lucide:info',
		},
		warn: {
			box: 'bg-amber-50 dark:bg-amber-900/15 border-amber-200 dark:border-amber-800/40',
			icon: 'text-amber-600 dark:text-amber-400',
			text: 'text-amber-800 dark:text-amber-200',
			button: 'bg-amber-500 hover:bg-amber-600 text-white dark:bg-amber-500 dark:hover:bg-amber-400 dark:text-slate-900',
			name: 'lucide:triangle-alert',
		},
		error: {
			box: 'bg-red-50 dark:bg-red-900/15 border-red-200 dark:border-red-800/40',
			icon: 'text-red-600 dark:text-red-400',
			text: 'text-red-700 dark:text-red-300',
			button: 'bg-red-600 hover:bg-red-700 text-white',
			name: 'lucide:circle-alert',
		},
	};

	const style = $derived(styles[tone]);
	const textSize = $derived(size === 'sm' ? 'text-2xs' : 'text-xs');
</script>

<div class="flex flex-wrap items-center gap-x-3 gap-y-2 px-2.5 py-2 rounded-lg border {style.box}">
	<div class="flex items-start gap-2 min-w-0 flex-1 basis-48">
		<Icon name={style.name} class="w-3.5 h-3.5 mt-px shrink-0 {style.icon}" />
		<div class="min-w-0 {textSize} leading-snug {style.text}">
			<p class="break-words">{message}</p>
			{#if detail}
				<p class="mt-0.5 opacity-80">{detail}</p>
			{/if}
		</div>
	</div>
	{#if action}
		<button
			type="button"
			class="inline-flex items-center gap-1.5 shrink-0 px-2.5 py-1 rounded-md {textSize} font-semibold shadow-sm transition-colors {style.button}"
			onclick={action.onclick}
		>
			{#if action.icon}<Icon name={action.icon} class="w-3.5 h-3.5" />{/if}
			{action.label}
		</button>
	{/if}
</div>
