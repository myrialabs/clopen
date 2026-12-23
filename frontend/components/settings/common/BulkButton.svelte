<script lang="ts">
	/** The small text button that picks or clears a whole list at once. */
	interface Props {
		label: string;
		/** What it acts on, for screen readers: "Select all — Skills". */
		of: string;
		onclick: () => void;
	}

	const { label, of, onclick }: Props = $props();
</script>

<button
	type="button"
	{onclick}
	aria-label="{label} — {of}"
	class="shrink-0 px-1.5 py-1 -my-1 rounded text-xs font-semibold text-violet-600 dark:text-violet-400 hover:bg-violet-500/10 transition-colors"
>
	{label}
</button>
