<!-- The tools, group by group. -->
<script lang="ts">
	import MenuTiles from './MenuTiles.svelte';
	import { toolGroups } from './tools';

	interface Props {
		/** A tool was picked; the menu around the tiles closes. */
		onPick: () => void;
	}

	const { onPick }: Props = $props();
</script>

{#each toolGroups() as group (group.name)}
	<MenuTiles
		name={group.name}
		tiles={group.items.map((item) => ({
			label: item.label,
			icon: item.icon,
			title: item.description,
			count: item.count,
			accent: item.count > 0 ? item.accent : undefined,
			run: () => {
				onPick();
				item.onClick();
			}
		}))}
	/>
{/each}
