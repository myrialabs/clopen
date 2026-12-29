<script lang="ts">
	import Button from '$frontend/components/common/display/Button.svelte';

	interface Props {
		label: string;
		path: string | null;
		buttonLabel: string;
		configured: boolean;
		busy: boolean;
		disabled: boolean;
		onAdd: () => void;
	}
	const { label, path, buttonLabel, configured, busy, disabled, onAdd }: Props = $props();
</script>

<div class="flex flex-col gap-2 rounded-lg border border-slate-200 p-3 dark:border-slate-800 sm:flex-row sm:items-center">
	<div class="min-w-0 flex-1">
		<p class="text-xs font-medium text-slate-700 dark:text-slate-300">{label}</p>
		<p class="mt-1 truncate font-mono text-[11px] text-slate-500 dark:text-slate-400" title={path ?? ''}>{path ?? 'Path not detected'}</p>
	</div>
	<Button
		variant="outline"
		size="sm"
		loading={busy}
		{disabled}
		onclick={onAdd}
		class={configured ? 'shrink-0 text-slate-500 dark:text-slate-400' : 'shrink-0 text-amber-700 dark:text-amber-400'}
	>
		{busy ? 'Adding…' : buttonLabel}
	</Button>
</div>
