<!--
  A type specimen for a font file, loaded through the FontFace API under a
  name of its own so it can't clash with the app's fonts, with what the font
  says about itself (family, style, version, glyph count).
-->
<script lang="ts">
	import { onDestroy } from 'svelte';
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import LoadingSpinner from '$frontend/components/common/feedback/LoadingSpinner.svelte';
	import { readFontInfo, type FontInfo } from '$frontend/utils/font-info';
	import { debug } from '$shared/utils/logger';

	interface Props {
		data: Blob;
		fileName: string;
	}

	const { data, fileName }: Props = $props();

	const SIZES = [12, 16, 24, 36, 48, 72];
	const GLYPHS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ abcdefghijklmnopqrstuvwxyz 0123456789 !?&@#%$€()[]{}.,;:';

	let family = $state<string | null>(null);
	let info = $state<FontInfo | null>(null);
	let isLoading = $state(true);
	let failed = $state(false);
	let sample = $state('The quick brown fox jumps over the lazy dog');
	let face: FontFace | null = null;
	let generation = 0;

	const details = $derived(
		[
			info?.style,
			info?.version?.replace(/^Version\s*/i, 'v'),
			info?.glyphs ? `${info.glyphs.toLocaleString()} glyphs` : null,
			info?.designer
		].filter((part): part is string => !!part)
	);

	function release() {
		if (face) document.fonts.delete(face);
		face = null;
	}

	$effect(() => {
		const source = data;
		const name = fileName;
		const current = ++generation;
		isLoading = true;
		failed = false;
		family = null;
		info = null;
		release();
		const id = `clopen-font-preview-${current}`;
		source
			.arrayBuffer()
			.then((buffer) => {
				info = readFontInfo(buffer);
				return new FontFace(id, buffer).load();
			})
			.then((loaded) => {
				if (current !== generation) return;
				document.fonts.add(loaded);
				face = loaded;
				family = id;
			})
			.catch((error) => {
				if (current !== generation) return;
				debug.error('file', `Failed to load font ${name}:`, error);
				failed = true;
			})
			.finally(() => {
				if (current === generation) isLoading = false;
			});
	});

	onDestroy(() => {
		generation++;
		release();
	});
</script>

{#if isLoading}
	<div class="flex items-center justify-center h-full">
		<LoadingSpinner size="lg" />
	</div>
{:else if failed || !family}
	<div class="flex flex-col items-center justify-center h-full gap-2 text-slate-500 text-xs">
		<Icon name="lucide:file-x" class="w-8 h-8 opacity-40" />
		<span>This browser can't load this font.</span>
	</div>
{:else}
	<div class="h-full overflow-auto bg-white dark:bg-slate-950 p-4 text-slate-900 dark:text-slate-100">
		<div class="mb-4 min-w-0">
			<p class="m-0 text-base font-semibold truncate" style="font-family: '{family}'">{info?.family ?? fileName}</p>
			{#if details.length > 0}
				<p class="m-0 mt-0.5 text-xs text-slate-500 dark:text-slate-400 truncate">{details.join(' · ')}</p>
			{/if}
		</div>
		<input
			type="text"
			bind:value={sample}
			aria-label="Sample text"
			class="w-full mb-4 h-8 px-3 text-xs rounded-md bg-slate-100 dark:bg-slate-900 border border-transparent focus:border-violet-500 outline-none text-slate-800 dark:text-slate-200"
		/>
		<div class="flex flex-col gap-3">
			{#each SIZES as size (size)}
				<div class="flex items-baseline gap-3 min-w-0">
					<span class="w-6 flex-shrink-0 text-right text-xs tabular-nums text-slate-400">{size}</span>
					<p class="m-0 min-w-0 break-words leading-tight" style="font-family: '{family}'; font-size: {size}px">
						{sample || ' '}
					</p>
				</div>
			{/each}
		</div>
		<p
			class="mt-6 mb-0 pt-4 border-t border-slate-200 dark:border-slate-800 text-2xl leading-relaxed break-all"
			style="font-family: '{family}'"
		>
			{GLYPHS}
		</p>
	</div>
{/if}
