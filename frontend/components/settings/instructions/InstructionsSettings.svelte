<script lang="ts">
	import Switch from '$frontend/components/common/form/Switch.svelte';
	import { onMount } from 'svelte';
	import Button from '$frontend/components/common/display/Button.svelte';
	import ArtifactGenerateBar from '$frontend/components/settings/common/ArtifactGenerateBar.svelte';
	import { instructionsStore } from '$frontend/stores/features/instructions.svelte';
	import { setActiveSection } from '$frontend/stores/ui/settings-modal.svelte';

	interface Props {
		showHeader?: boolean;
	}

	const { showHeader = true }: Props = $props();

	let content = $state('');
	let enabled = $state(true);
	let loaded = $state(false);
	let saving = $state(false);
	let error = $state<string | null>(null);
	let savedAt = $state<string | null>(null);

	onMount(async () => {
		const data = await instructionsStore.fetchGlobal();
		if (data) {
			content = data.content;
			enabled = data.enabled;
			savedAt = data.updatedAt;
		}
		loaded = true;
	});

	async function save() {
		saving = true;
		error = null;
		try {
			await instructionsStore.saveGlobal(content, enabled);
			savedAt = instructionsStore.global?.updatedAt ?? null;
		} catch (e) {
			error = e instanceof Error ? e.message : 'Save failed';
		} finally {
			saving = false;
		}
	}
</script>

<div class="space-y-6">
	{#if showHeader}
		<div>
			<h3 class="text-base font-bold text-slate-900 dark:text-slate-100 mb-1.5">Instructions</h3>
			<p class="text-sm text-slate-600 dark:text-slate-500">
				A shared instruction block injected into every engine's memory file.
			</p>
		</div>
	{/if}

	<ArtifactGenerateBar
		artifactType="instruction"
		placeholder={'Describe the instructions, e.g. "always answer concisely and prefer TypeScript"'}
		onNavigateArtifacts={() => setActiveSection('artifacts')}
		onGenerated={(f) => { if (typeof f.content === 'string') content = f.content; }}
	/>

	<div class="space-y-2">
		<div class="flex items-center justify-between">
			<label for="instructions-body" class="block text-sm font-semibold text-slate-700 dark:text-slate-300">Global instructions</label>
			<label class="inline-flex items-center gap-2 text-xs text-slate-500 dark:text-slate-400 cursor-pointer">
				<Switch checked={enabled} onchange={() => (enabled = !enabled)} label={enabled ? 'Disable instructions' : 'Enable instructions'} />
				Enabled
			</label>
		</div>
		<textarea
			id="instructions-body"
			bind:value={content}
			rows="16"
			disabled={!loaded}
			placeholder={'e.g. Always respond concisely. Prefer TypeScript. Follow the project conventions in CONTRIBUTING.md.'}
			class="field font-mono resize-y"
		></textarea>
	</div>

	{#if error}
		<p class="text-xs text-red-500">{error}</p>
	{/if}

	<div class="flex items-center justify-between">
		<p class="text-[11px] text-slate-400">
			{#if savedAt}Last saved {savedAt}{/if}
		</p>
		<Button variant="primary" loading={saving} disabled={!loaded} onclick={save}>Save</Button>
	</div>
</div>
