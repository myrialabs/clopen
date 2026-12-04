<!--
  A file's name and its folder on one line, the way native Git UIs show them.

  The name keeps its width and the folder gives way first: "button.ts
  …/components" says which file it is, "butt… …nents" says nothing.

  The folder is cut from the front (`dir="rtl"`) so its end — the part next to
  the name — stays visible. Its text sits in an LTR isolate: a bare RTL run
  moves neutral characters at its edges, so `.github/workflows` would read
  `github/workflows.`.
-->
<script lang="ts">
	interface Props {
		path: string;
		/** Classes for the name — weight and colour differ between lists. */
		nameClass?: string;
	}

	const { path, nameClass = 'font-medium' }: Props = $props();

	const parts = $derived.by(() => {
		const segments = path.split(/[\\/]/);
		const fileName = segments.pop() || path;
		return { fileName, dirPath: segments.join('/') };
	});
</script>

<div class="flex items-baseline gap-1.5 min-w-0 flex-1 overflow-hidden">
	<span class="text-sm truncate shrink-0 max-w-full {nameClass}">{parts.fileName}</span>
	{#if parts.dirPath}
		<span class="text-2xs text-slate-400 dark:text-slate-500 truncate min-w-0" dir="rtl"><bdi dir="ltr">{parts.dirPath}</bdi></span>
	{/if}
</div>
