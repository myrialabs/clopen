<script lang="ts">
	/**
	 * What a cleanup removes and what it keeps, the same way in every dialog:
	 * one line each, a small icon in a tinted circle, text in the normal colour.
	 * Removed first — it is what the user is deciding about.
	 */
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import type { CleanupEffects } from './storage-copy';

	interface Props {
		effects: CleanupEffects;
	}

	const { effects }: Props = $props();
</script>

<ul class="flex flex-col gap-1.5">
	{#each effects.lose as line (line)}
		<li class="flex items-center gap-2 text-sm text-slate-700 dark:text-slate-300">
			<span class="flex items-center justify-center w-4 h-4 rounded-full bg-red-500/15 text-red-600 dark:text-red-400 shrink-0">
				<Icon name="lucide:minus" class="w-3 h-3" />
			</span>
			<span>Removes {line.charAt(0).toLowerCase() + line.slice(1)}</span>
		</li>
	{/each}
	{#each effects.keep as line (line)}
		<li class="flex items-center gap-2 text-sm text-slate-700 dark:text-slate-300">
			<span class="flex items-center justify-center w-4 h-4 rounded-full bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 shrink-0">
				<Icon name="lucide:check" class="w-3 h-3" />
			</span>
			<span>Keeps {line.charAt(0).toLowerCase() + line.slice(1)}</span>
		</li>
	{/each}
	{#if effects.note}
		<li class="flex items-center gap-2 text-sm text-slate-500 dark:text-slate-400">
			<span class="flex items-center justify-center w-4 h-4 rounded-full bg-amber-500/15 text-amber-600 dark:text-amber-400 shrink-0">
				<Icon name="lucide:clock" class="w-3 h-3" />
			</span>
			<span>{effects.note}</span>
		</li>
	{/if}
</ul>
