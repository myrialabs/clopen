<script lang="ts">
	import MenuSurface from '$frontend/components/common/overlay/MenuSurface.svelte';
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import { clickOutside } from '$frontend/utils/click-outside';
	import ws from '$frontend/utils/ws';
	import { mobileDevState } from '$frontend/stores/features/mobile-dev.svelte';
	import ToolsGrid from './ToolsGrid.svelte';
	import { toolsActive } from './tools';

	interface Props {
		collapsed?: boolean;
	}

	const { collapsed = false }: Props = $props();

	let isOpen = $state(false);

	const hasActivity = $derived(toolsActive());

	function toggleMenu() {
		isOpen = !isOpen;
		if (isOpen) void refreshMobileDevActivity();
	}

	async function refreshMobileDevActivity(): Promise<void> {
		try {
			const status = await ws.http('mobile-dev:emulator-running', {});
			mobileDevState.emulatorRunning = status.running;
		} catch {
			// Keep the last known activity state if the mobile probe is unavailable.
		}
	}

	function handleClickOutside() {
		isOpen = false;
	}
</script>

<div class="relative" use:clickOutside={handleClickOutside}>
	{#if collapsed}
		<!-- Collapsed: Icon Only -->
		<button
			type="button"
			class="flex items-center justify-center bg-transparent border-none text-slate-500 cursor-pointer transition-all duration-150 relative w-9 h-9 rounded-lg hover:bg-violet-500/10 hover:text-slate-900 dark:hover:text-slate-100
				{isOpen ? 'bg-violet-500/10 text-slate-900 dark:text-slate-100' : ''}"
			onclick={toggleMenu}
			aria-label="More Tools"
			aria-expanded={isOpen}
			title="More Tools"
		>
			<Icon name="lucide:wrench" class="w-5 h-5" />
			{#if hasActivity}
				<span
					class="absolute top-0.5 right-0.5 w-2 h-2 rounded-full bg-green-500 border-2 border-slate-50 dark:border-slate-900/95"
				></span>
			{/if}
		</button>
	{:else}
		<!-- Expanded: Full Width -->
		<button
			type="button"
			class="flex items-center gap-2.5 w-full py-2.5 px-3 bg-transparent border-none rounded-lg text-slate-500 text-sm cursor-pointer transition-all duration-150 hover:bg-violet-500/10 hover:text-slate-900 dark:hover:text-slate-100
				{isOpen ? 'bg-violet-500/10 text-slate-900 dark:text-slate-100' : ''}"
			onclick={toggleMenu}
			aria-label="More Tools"
			aria-expanded={isOpen}
		>
			<div class="relative">
				<Icon name="lucide:wrench" class="w-4 h-4" />
				{#if hasActivity}
					<span
						class="absolute -top-1 -right-1 w-2 h-2 bg-green-500 rounded-full border-2 border-slate-50 dark:border-slate-900/95"
					></span>
				{/if}
			</div>
			<span class="flex-1 text-left">More Tools</span>
		</button>
	{/if}

	{#if isOpen}
		<!--
			The menu grows with every tool that lands, so it is capped at the
			viewport and scrolls rather than being sized by its contents. It opens
			upward from a button that sits at the bottom of the sidebar, so an
			uncapped list ran off the top of the screen — and did so first on the
			small screens that can least afford it.
		-->
		<MenuSurface prefer="start" width="w-96" class="max-h-[28rem]" label="More Tools" onClose={() => (isOpen = false)}>
			<ToolsGrid onPick={() => (isOpen = false)} />
		</MenuSurface>
	{/if}
</div>
