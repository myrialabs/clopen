<script lang="ts">
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import { fitAbove, MENU_MAX_HEIGHT } from '$frontend/utils/fit-above';
	import type { AvailableSkill } from '$frontend/stores/features/skills.svelte';

	interface Props {
		/** Slash-invocable skills, already filtered by the typed query. */
		commands: AvailableSkill[];
		activeIndex: number;
		onselect: (command: AvailableSkill) => void;
		onhover: (index: number) => void;
	}

	const { commands, activeIndex, onselect, onhover }: Props = $props();
</script>

<div
	data-fit-above-menu
	class="absolute bottom-full left-0 mb-2 w-full max-w-xl z-50 overflow-hidden rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 shadow-lg"
	role="listbox"
	aria-label="Commands"
>
	<div use:fitAbove={{ max: MENU_MAX_HEIGHT, chrome: 2 + 12, key: commands.length }} class="overflow-y-auto py-1">
		{#each commands as command, i (command.slug)}
			<button
				type="button"
				role="option"
				aria-selected={i === activeIndex}
				class="w-full flex items-start gap-2.5 px-3 py-2 text-left transition-colors
					{i === activeIndex ? 'bg-violet-500/10' : 'hover:bg-slate-100 dark:hover:bg-slate-800'}"
				onmousedown={(e) => { e.preventDefault(); onselect(command); }}
				onmousemove={() => onhover(i)}
			>
				<Icon name="lucide:terminal" class="w-4 h-4 mt-0.5 shrink-0 text-violet-600" />
				<div class="min-w-0 flex-1">
					<div class="flex items-center gap-2 flex-wrap">
						<span class="font-semibold text-sm text-slate-900 dark:text-slate-100">/{command.slug}</span>
						{#if command.scope === 'project'}
							<span class="px-1.5 py-px rounded text-3xs font-medium uppercase tracking-wide bg-slate-100 dark:bg-slate-800 text-slate-500" title="Carried by this repository">Repo</span>
						{/if}
						{#if command.argumentHint}
							<span class="text-[11px] font-mono text-slate-400">{command.argumentHint}</span>
						{/if}
					</div>
					{#if command.description}
						<p class="text-xs text-slate-500 dark:text-slate-400 truncate">{command.description}</p>
					{/if}
				</div>
			</button>
		{/each}
	</div>
</div>
