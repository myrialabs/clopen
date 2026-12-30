<!-- One engine's installer. The name comes from ENGINES, so it is spelled as everywhere else. -->
<script lang="ts">
	import { ENGINES, type EngineType } from '$shared/constants/engines';
	import ToolInstallCard from './ToolInstallCard.svelte';

	interface Props {
		engine: EngineType;
		startOpen?: boolean;
		onInstalled?: () => void;
	}

	const { engine, startOpen, onInstalled }: Props = $props();

	const name = $derived(ENGINES.find((entry) => entry.type === engine)?.name ?? engine);
	// Every installer id is its engine type, except Claude Code's, which installs as the `claude` CLI.
	const tool = $derived(engine === 'claude-code' ? 'claude' : engine);
</script>

<ToolInstallCard {tool} title={name} description="Used by clopen to run the {name} agent." {startOpen} {onInstalled} />
