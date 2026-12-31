<!-- How the panels are laid out, beside the project they show. -->
<script lang="ts">
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import LayoutPreview from '$frontend/components/settings/appearance/LayoutPreview.svelte';
	import {
		builtInPresets,
		applyLayoutPreset,
		type LayoutPreset
	} from '$frontend/stores/ui/workspace.svelte';
	import { clickOutside } from '$frontend/utils/click-outside';
	import MenuSurface from '$frontend/components/common/overlay/MenuSurface.svelte';

	/** The narrow sidebar, where it stays smaller than the project tile above it. */
	const { collapsed = false }: { collapsed?: boolean } = $props();

	let isOpen = $state(false);

	// Group presets by category
	const presetCategories = [
		{
			name: 'Single Panel',
			presets: builtInPresets.slice(0, 1)
		},
		{
			name: 'Two Panels',
			presets: builtInPresets.slice(1, 4)
		},
		{
			name: 'Three Panels',
			presets: builtInPresets.slice(4, 8)
		},
		{
			name: 'Four Panels',
			presets: builtInPresets.slice(8, 11)
		},
		{
			name: 'Five Panels',
			presets: builtInPresets.slice(11, 12)
		}
	];

	// Filter visible presets and categories
	const visibleCategories = $derived(
		presetCategories.filter((category) => category.presets.length > 0)
	);

	function toggleMenu() {
		isOpen = !isOpen;
	}

	function handleApplyPreset(preset: LayoutPreset) {
		applyLayoutPreset(preset);
		isOpen = false;
	}

	function handleClickOutside() {
		isOpen = false;
	}
</script>

<div class="relative" use:clickOutside={handleClickOutside}>
	<button
		type="button"
		class="flex items-center justify-center {collapsed ? 'w-7 h-6 pointer-coarse:w-9 pointer-coarse:h-9 rounded-md' : 'w-7 h-6 rounded-md'} border-none cursor-pointer transition-colors hover:bg-violet-500/15 hover:text-slate-900 dark:hover:text-slate-100
			{isOpen ? 'bg-violet-500/15 text-slate-900 dark:text-slate-100' : 'bg-transparent text-slate-500 dark:text-slate-400'}"
		onclick={toggleMenu}
		aria-label="Layout presets"
		aria-expanded={isOpen}
		title="Layout presets"
	>
		<Icon name="lucide:layout-template" class={collapsed ? 'w-3.5 h-3.5' : 'w-4 h-4'} />
	</button>

	{#if isOpen}
		<MenuSurface prefer="start" width="w-86" class="max-h-[32rem]" label="Layout presets" onClose={() => (isOpen = false)}>
			<div class="py-1.5">
				<!-- Layout Presets Header -->
				<div
					class="px-3 py-1.5 text-xs font-semibold text-slate-600 dark:text-slate-500 uppercase tracking-wider"
				>
					Layout Presets
				</div>

				<!-- Categories -->
				{#each visibleCategories as category, categoryIndex}
					<!-- Category Name -->
					<div
						class="px-3 py-1.5 mt-2 text-xs font-medium text-violet-600 dark:text-violet-400 uppercase tracking-wide"
					>
						{category.name}
					</div>

					<!-- Presets in Category - 2 Column Grid -->
					<div class="grid grid-cols-2 gap-2 px-3">
						{#each category.presets as preset}
							<button
								type="button"
								class="flex items-center p-2.5 bg-transparent border border-slate-200 dark:border-slate-800 rounded-lg text-slate-700 dark:text-slate-300 text-sm text-left cursor-pointer transition-all duration-150 hover:bg-violet-500/10 hover:border-violet-500/20"
								onclick={() => handleApplyPreset(preset)}
							>
								<div class="flex flex-col gap-1 flex-1 min-w-0">
									<span class="font-medium text-xs">{preset.name}</span>
									<!-- Visual Preview -->
									<div class="w-full">
										<LayoutPreview layout={preset.layout} size="small" />
									</div>
								</div>
							</button>
						{/each}
					</div>

					<!-- Divider (except for last category) -->
					{#if categoryIndex < visibleCategories.length - 1}
						<div class="my-2 mx-3 border-t border-slate-200 dark:border-slate-800"></div>
					{/if}
				{/each}
			</div>
		</MenuSurface>
	{/if}
</div>
