<script lang="ts">
	import type { SelectProps } from '$shared/types/ui/components';
	import Icon from '$frontend/components/common/display/Icon.svelte';

	let {
		value = $bindable(''),
		placeholder = 'Select an option...',
		disabled = false,
		error = '',
		label = '',
		required = false,
		options = [],
		onchange,
		class: className = '',
		...props
	}: SelectProps & { class?: string } = $props();

	// Generate unique ID for select
	const selectId = `select-${Math.random().toString(36).substr(2, 9)}`;

	const selectClasses = $derived(`field ${error ? 'border-red-400! focus:ring-red-500/20!' : ''} ${className}`);

	function handleChange(event: Event) {
		const target = event.target as HTMLSelectElement;
		value = target.value;
		if (onchange) {
			onchange(value);
		}
	}
</script>

<div class="space-y-1">
	{#if label}
		<label for={selectId} class="block text-sm font-semibold text-slate-700 dark:text-slate-300">
			{label}
			{#if required}
				<span class="text-red-500 ml-1">*</span>
			{/if}
		</label>
	{/if}

	<div class="relative">
		<select
			id={selectId}
			{value}
			{disabled}
			{required}
			class={selectClasses}
			onchange={handleChange}
			{...props}
		>
			{#if placeholder && !value}
				<option value="" disabled class="text-slate-400 dark:text-slate-500">
					{placeholder}
				</option>
			{/if}
			{#each options as option}
				<option 
					value={option.value} 
					disabled={option.disabled}
					class="text-slate-900 dark:text-slate-100 bg-white dark:bg-slate-900"
				>
					{option.label}
				</option>
			{/each}
		</select>
	</div>

	{#if error}
		<p class="text-sm text-red-600 dark:text-red-400 flex items-center mt-1 font-medium">
			<Icon name="lucide:circle-alert" class="w-4 h-4 mr-1" />
			{error}
		</p>
	{/if}
</div>