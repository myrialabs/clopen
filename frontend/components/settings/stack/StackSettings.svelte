<script lang="ts">
	import EngineInstallCard from './EngineInstallCard.svelte';
	import ToolInstallCard from './ToolInstallCard.svelte';
	import PreviewPackCard from './PreviewPackCard.svelte';
	import MobileDevSettings from './mobile-dev/MobileDevSettings.svelte';
	import { ENGINES } from '$shared/constants/engines';
</script>

<div class="space-y-6">
	<!-- Engines -->
	<section class="space-y-2.5">
		<h4 class="text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">Agents</h4>
		<div class="space-y-2">
			{#each ENGINES as engine (engine.type)}
				<EngineInstallCard engine={engine.type} />
			{/each}
		</div>
	</section>

	<!-- Utilities -->
	<section class="space-y-2.5">
		<h4 class="text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">Utilities</h4>
		<div class="space-y-2">
			<ToolInstallCard
				tool="git"
				title="Git"
				description="Used by clopen for source control and project syncing."
			/>

			<ToolInstallCard
				tool="chrome"
				title="Chrome"
				description="Used by clopen to render the browser preview."
			/>

			<PreviewPackCard />
		</div>
	</section>

	<MobileDevSettings />
</div>
