<!-- What applies to the open project only, under it in the sidebar and the phone's project list: which worktree, and how its panels are laid out. -->
<script lang="ts">
	import WorktreeSwitcher from '$frontend/components/worktree/WorktreeSwitcher.svelte';
	import { viewport } from '$frontend/stores/ui/viewport.svelte';
	import ViewMenu from './ViewMenu.svelte';

	/** The narrow sidebar: icons only, one under the other. */
	const { collapsed = false, onSwitch }: { collapsed?: boolean; onSwitch?: () => void } = $props();
</script>

<!-- Pulled up under the name: the row above is as high as its tile, which would leave a gap between the two lines. -->
<div class={collapsed ? 'flex flex-col items-center' : 'relative flex items-center justify-between gap-1 min-w-0 -mt-1 pointer-coarse:-mt-2'}>
	<WorktreeSwitcher {collapsed} {onSwitch} />
	<!-- A compact screen shows one panel at a time, so there is no layout to pick. -->
	{#if !viewport.isCompact}<ViewMenu {collapsed} />{/if}
</div>
