<script lang="ts">
	import type { ButtonProps } from '$shared/types/ui';

	const {
		variant = 'primary',
		size = 'md',
		disabled = false,
		loading = false,
		type = 'button',
		onclick,
		class: className = '',
		children,
		...props
	}: ButtonProps & { class?: string; children?: import('svelte').Snippet } = $props();

	// Generate modern AI button classes based on props
	// A button that is busy keeps its full colour and shows a spinner: fading it
	// like a disabled one made "working on it" read as "unavailable".
	const baseClasses =
		'inline-flex items-center justify-center font-semibold transition-colors duration-200 focus:outline-none';

	const variantClasses = {
		primary: 'bg-violet-600 hover:bg-violet-700 text-white',
		secondary:
			'bg-violet-600 hover:bg-violet-700 text-white',
		outline:
			'border border-slate-300 dark:border-slate-600 text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800',
		ghost:
			'text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800',
		// For confirming something outward-facing and hard to undo. Added because
		// every destructive confirm in the app had hand-rolled its own rose
		// classes, which is how two of them end up different shades.
		danger: 'bg-rose-600 hover:bg-rose-700 text-white'
	};

	const sizeClasses = {
		sm: 'px-2.5 md:px-3 py-2 text-xs md:text-sm rounded-md',
		md: 'px-3 md:px-4 py-2.5 text-sm rounded-lg',
		lg: 'px-4 md:px-6 py-3 text-sm md:text-base rounded-lg'
	};

	const stateClasses = $derived(loading ? 'cursor-wait' : disabled ? 'opacity-50 cursor-not-allowed' : '');
	const buttonClasses = $derived(`${baseClasses} ${variantClasses[variant]} ${sizeClasses[size]} ${stateClasses} ${className}`);

	function handleClick() {
		if (!disabled && !loading && onclick) {
			onclick();
		}
	}

	function handleKeyPress(event: KeyboardEvent) {
		if (event.key === 'Enter' || event.key === ' ') {
			event.preventDefault();
			handleClick();
		}
	}
</script>

<button
	{type}
	disabled={disabled || loading}
	class={buttonClasses}
	onclick={handleClick}
	onkeydown={handleKeyPress}
	aria-busy={loading}
	aria-disabled={disabled}
	{...props}
>
	{#if loading}
		<span class="animate-spin rounded-full h-3.5 w-3.5 shrink-0 mr-1.5 border-2 border-current border-t-transparent"></span>
	{/if}

	{#if children}
		{@render children()}
	{/if}
</button>
