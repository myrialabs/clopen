<script lang="ts">
	import ToolInstallCard from './ToolInstallCard.svelte';
	import PreviewPackCard from './PreviewPackCard.svelte';

	interface Props {
		showHeader?: boolean;
	}

	const { showHeader = true }: Props = $props();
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
			<ToolInstallCard
				tool="opencode"
				title="OpenCode"
				description="Used by clopen to run the OpenCode engine."
			/>

			<ToolInstallCard
				tool="claude"
				title="Claude Code"
				description="Used by clopen to run the Claude Code engine."
			/>

			<ToolInstallCard
				tool="copilot"
				title="GitHub Copilot CLI"
				description="Used by clopen to run the GitHub Copilot engine."
			/>

			<ToolInstallCard
				tool="codex"
				title="Codex CLI"
				description="Used by clopen to run the OpenAI Codex engine."
			/>

			<ToolInstallCard
				tool="qwen"
				title="Qwen Code CLI"
				description="Used by clopen to run the Qwen Code engine."
			/>

			<ToolInstallCard
				tool="pi"
				title="Pi"
				description="Used by clopen to run the Pi engine."
			/>

			<ToolInstallCard
				tool="cline"
				title="Cline"
				description="Used by clopen to run the Cline engine."
			/>

			<ToolInstallCard
				tool="cursor"
				title="Cursor"
				description="Used by clopen to run the Cursor engine."
			/>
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
</div>
