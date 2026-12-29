<script lang="ts">
	import ToolInstallCard from './ToolInstallCard.svelte';
	import PreviewPackCard from './PreviewPackCard.svelte';
	import MobileDevSettings from './mobile-dev/MobileDevSettings.svelte';
	import { ENGINES, type EngineType } from '$shared/constants/engines';

	interface Props {
		showHeader?: boolean;
	}

	const { showHeader = true }: Props = $props();

	// Engine cards take their name from ENGINES, so Stack never spells an engine
	// differently from the rest of the app. Every Stack id is its engine type,
	// except Claude Code's, which installs as the `claude` CLI.
	function stackToolId(engine: EngineType) {
		return engine === 'claude-code' ? 'claude' : engine;
	}
</script>

<div class="space-y-6">
	{#if showHeader}
		<div>
			<h3 class="text-base font-bold text-slate-900 dark:text-slate-100 mb-1.5">Stack</h3>
			<p class="text-sm text-slate-600 dark:text-slate-500">
				Install binaries clopen depends on, directly on the server.
			</p>
		</div>
	{/if}

	<!-- Engines -->
	<section class="space-y-2.5">
		<h4 class="text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">Engines</h4>
		<div class="space-y-2">
			{#each ENGINES as engine (engine.type)}
				<ToolInstallCard
					tool={stackToolId(engine.type)}
					title={engine.name}
					description="Used by clopen to run the {engine.name} engine."
				/>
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
