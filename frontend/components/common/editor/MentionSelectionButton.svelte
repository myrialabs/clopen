<!--
  "Mention in chat" over whatever has text selected — an editor, a diff, a
  terminal, a note. One button, in the same corner everywhere, so a selection
  always offers the chat the same way. The context menu and ⌘⇧M / Ctrl+Shift+M
  do the same thing.
-->
<script lang="ts">
	import { fade } from 'svelte/transition';
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import { mentionShortcutLabel } from '$frontend/utils/platform';

	interface Props {
		onclick: () => void;
		/** Where it sits; the top-right corner of the nearest positioned parent by default. */
		class?: string;
	}

	const { onclick, class: position = 'absolute top-2 right-4' }: Props = $props();
</script>

<button
	type="button"
	transition:fade={{ duration: 120 }}
	onmousedown={(event) => event.preventDefault()}
	{onclick}
	class="{position} z-10 inline-flex items-center gap-1.5 h-7 px-2.5 rounded-md border border-slate-200 dark:border-slate-700 bg-white/95 dark:bg-slate-900/95 text-xs font-sans font-medium text-slate-700 dark:text-slate-200 shadow-sm hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
	title="Attach the selection to the message box ({mentionShortcutLabel()})"
>
	<Icon name="lucide:at-sign" class="w-3.5 h-3.5 text-violet-600 dark:text-violet-400" />
	Mention in chat
</button>
