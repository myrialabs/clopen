<!--
  On or off, taking effect at once. A choice that waits for a Save button is a
  checkbox instead (`<input type="checkbox">`, styled in app.css).

  Without `onchange` it only shows the state, for a row that is itself the
  button or label.
-->
<script lang="ts">
	interface Props {
		checked: boolean;
		onchange?: () => void;
		/** Accessible name; required when it can be pressed. */
		label?: string;
		title?: string;
		disabled?: boolean;
	}

	const { checked, onchange, label, title, disabled = false }: Props = $props();

	const track = $derived(
		`relative inline-block w-10 h-6 shrink-0 rounded-full transition-colors duration-200 ${checked ? 'bg-violet-600' : 'bg-slate-300 dark:bg-slate-700'} ${disabled ? 'opacity-50 cursor-not-allowed' : ''}`
	);
</script>

{#snippet knob()}
	<span class="absolute top-0.5 left-0.5 w-5 h-5 rounded-full bg-white shadow-sm transition-transform duration-200 {checked ? 'translate-x-4' : ''}"></span>
{/snippet}

{#if onchange}
	<button
		type="button"
		role="switch"
		aria-checked={checked}
		aria-label={label}
		title={title ?? label}
		{disabled}
		onclick={onchange}
		class="{track} border-none p-0 focus-visible:ring-2 focus-visible:ring-violet-500/40"
	>
		{@render knob()}
	</button>
{:else}
	<span class={track} aria-hidden="true">{@render knob()}</span>
{/if}
