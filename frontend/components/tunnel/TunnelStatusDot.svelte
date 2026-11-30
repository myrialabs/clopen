<script lang="ts">
	import { TONE_DOT, type TunnelStatusView } from '$frontend/utils/tunnel-health';

	interface Props {
		status: TunnelStatusView;
		size?: 'sm' | 'md';
	}

	const { status, size = 'sm' }: Props = $props();
	const box = $derived(size === 'md' ? 'w-2 h-2' : 'w-1.5 h-1.5');
</script>

<span class="relative flex {box} shrink-0" title={status.title}>
	{#if status.tone === 'busy'}
		<span class="absolute inline-flex w-full h-full rounded-full bg-amber-400 opacity-75 animate-ping"></span>
	{/if}
	<span class="relative inline-flex {box} rounded-full {TONE_DOT[status.tone]}"></span>
</span>
