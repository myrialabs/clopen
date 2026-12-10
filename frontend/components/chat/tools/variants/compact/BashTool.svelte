<script lang="ts">
	import type { ToolUseBlock, BashInput } from '$shared/types/unified';
	import { ToolRow } from './components';
	import BackgroundBadge from '../../BackgroundBadge.svelte';
	import { shortenDetachCommand } from '$shared/utils/detach-command';

	const { toolInput }: { toolInput: ToolUseBlock } = $props();
	const input = $derived(toolInput.input as BashInput);

	// clopen-detach is called by its full path; shown by name.
	const command = $derived(shortenDetachCommand(input.command || ''));
	const description = $derived(input.description || '');
	const label = $derived(description || 'Ran');
</script>

<!-- Output opens under the row, like every other tool's details -->
<ToolRow
	icon="lucide:square-terminal"
	{label}
	inlineCode={command}
>
	{#snippet badge()}
		<BackgroundBadge toolUseId={toolInput.id} requested={!!input.runInBackground} />
	{/snippet}
</ToolRow>
