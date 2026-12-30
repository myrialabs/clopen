<script lang="ts">
	import type { InputProps } from '$shared/types/ui/components';
	import Icon from '$frontend/components/common/display/Icon.svelte';

	let {
		value = $bindable(''),
		placeholder = '',
		type = 'text',
		disabled = false,
		error = '',
		label = '',
		required = false,
		onchange,
		class: className = '',
		...props
	}: InputProps & { class?: string } = $props();

	// Generate unique ID for input
	const inputId = `input-${Math.random().toString(36).substr(2, 9)}`;

	const inputClasses = $derived(`field ${error ? 'border-red-400! focus:ring-red-500/20!' : ''} ${className}`);

	function handleInput(event: Event) {
		const target = event.target as HTMLInputElement;
		value = target.value;
		if (onchange) {
			onchange(value);
		}
	}
</script>

<div class="space-y-1">
	{#if label}
		<label for={inputId} class="block text-sm font-semibold text-slate-700 dark:text-slate-300">
			{label}
			{#if required}
				<span class="text-red-500 ml-1">*</span>
			{/if}
		</label>
	{/if}

	<input
		id={inputId}
		{type}
		{value}
		{placeholder}
		{disabled}
		{required}
		class={inputClasses}
		oninput={handleInput}
		autocomplete="off"
		{...props}
	/>

	{#if error}
		<p class="text-sm text-red-600 dark:text-red-400 flex items-center mt-1 font-medium">
			<Icon name="lucide:circle-alert" class="w-4 h-4 mr-1" />
			{error}
		</p>
	{/if}
</div>
