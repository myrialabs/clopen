<!-- A range input that knows how full it is; the look is in app.css. -->
<script lang="ts">
	import type { HTMLInputAttributes } from 'svelte/elements';

	let { value = $bindable(0), min = 0, max = 100, ...rest }: HTMLInputAttributes & { value?: number } = $props();

	const filled = $derived((Number(value) - Number(min)) / (Number(max) - Number(min) || 1));
</script>

<input {...rest} type="range" {min} {max} bind:value style:--filled={filled} />
