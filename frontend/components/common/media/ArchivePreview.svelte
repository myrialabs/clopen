<!--
  What is inside an archive — ZIP and everything built on it (APK, JAR, IPA,
  wheels…), tar in its compressed flavours, 7z and single compressed files —
  read in the browser with ZipKit. Picking a file opens it in the same
  preview, unpacked on demand; only the table of contents is read up front
  for a ZIP.
-->
<script lang="ts">
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import LoadingSpinner from '$frontend/components/common/feedback/LoadingSpinner.svelte';
	import MediaPreview from './MediaPreview.svelte';
	import { getFileIcon } from '$frontend/utils/file-icon-mappings';
	import { formatFileSize } from '$frontend/utils/format';
	import { debug } from '$shared/utils/logger';

	interface Props {
		data: Blob;
		fileName: string;
	}

	const { data, fileName }: Props = $props();

	interface Entry {
		name: string;
		size: number;
	}

	/** Rows drawn at once; a filter narrows the rest down. */
	const MAX_ROWS = 2000;
	/** Decompressed bytes a tarball may cost just to be listed. */
	const MAX_WALK_BYTES = 1024 * 1024 * 1024;

	let entries = $state<Entry[]>([]);
	let isZip = $state(false);
	let isLoading = $state(true);
	let failed = $state(false);
	let query = $state('');
	let opened = $state<Entry | null>(null);
	let generation = 0;

	const totalSize = $derived(entries.reduce((sum, entry) => sum + Math.max(0, entry.size), 0));
	const filtered = $derived.by(() => {
		const needle = query.trim().toLowerCase();
		return needle ? entries.filter((entry) => entry.name.toLowerCase().includes(needle)) : entries;
	});

	/** The tar flavour a name implies — their magic bytes only say "gzip" or "xz". */
	function tarFormat(name: string): 'tar.gz' | 'tar.zst' | 'tar.xz' | 'tar.bz2' | undefined {
		const lower = name.toLowerCase();
		if (lower.endsWith('.tar.gz') || lower.endsWith('.tgz')) return 'tar.gz';
		if (lower.endsWith('.tar.zst') || lower.endsWith('.tzst')) return 'tar.zst';
		if (lower.endsWith('.tar.xz') || lower.endsWith('.txz')) return 'tar.xz';
		if (lower.endsWith('.tar.bz2') || lower.endsWith('.tbz') || lower.endsWith('.tbz2')) return 'tar.bz2';
		return undefined;
	}

	/** A lone .gz/.xz holds one file: name it after the archive. */
	function loneEntryName(name: string): string {
		return name.replace(/\.(gz|gzip|zst|xz|bz2|bzip2|lz4)$/i, '');
	}

	/** tar's entry for its own root, and the "./" it puts before every name. */
	function cleanName(name: string): string {
		return name.replace(/^\.\//, '');
	}

	async function bytesOf(source: Blob): Promise<Uint8Array> {
		return new Uint8Array(await source.arrayBuffer());
	}

	async function readEntries(source: Blob, name: string): Promise<{ entries: Entry[]; zip: boolean }> {
		const zipkit = await import('@myrialabs/zipkit');
		const bytes = await bytesOf(source);
		if (zipkit.detectFormat(bytes) === 'zip') {
			const listed = await zipkit.listEntries(bytes);
			return {
				entries: listed.filter((entry) => !entry.name.endsWith('/')).map((entry) => ({ name: entry.name, size: entry.size })),
				zip: true
			};
		}
		const found: Entry[] = [];
		const stream = zipkit.extractStream(bytes, {
			format: tarFormat(name),
			maxTotalBytes: MAX_WALK_BYTES,
			entryName: loneEntryName(name),
			filter: (info) => {
				const clean = cleanName(info.name);
				if (clean && info.type === 'file') found.push({ name: clean, size: info.size });
				return false;
			}
		});
		for await (const chunk of stream) void chunk;
		return { entries: found, zip: false };
	}

	/** One entry's bytes, unpacked on demand. */
	async function extractEntry(entry: Entry): Promise<Blob | null> {
		const zipkit = await import('@myrialabs/zipkit');
		const bytes = await bytesOf(data);
		if (isZip) {
			const [match] = await zipkit.unzip(bytes, { filter: (info) => info.name === entry.name });
			return match ? new Blob([match.data as Uint8Array<ArrayBuffer>]) : null;
		}
		const parts: Uint8Array[] = [];
		for await (const { chunk } of zipkit.extractStream(bytes, {
			format: tarFormat(fileName),
			maxTotalBytes: MAX_WALK_BYTES,
			entryName: loneEntryName(fileName),
			filter: (info) => cleanName(info.name) === entry.name
		})) {
			if (chunk.byteLength > 0) parts.push(chunk);
		}
		return new Blob(parts as Uint8Array<ArrayBuffer>[]);
	}

	$effect(() => {
		const source = data;
		const name = fileName;
		const current = ++generation;
		isLoading = true;
		failed = false;
		entries = [];
		query = '';
		opened = null;
		readEntries(source, name)
			.then((result) => {
				if (current !== generation) return;
				entries = result.entries.sort((a, b) => a.name.localeCompare(b.name));
				isZip = result.zip;
			})
			.catch((error) => {
				if (current !== generation) return;
				debug.error('file', `Failed to list ${name}:`, error);
				failed = true;
			})
			.finally(() => {
				if (current === generation) isLoading = false;
			});
	});

	function splitPath(path: string): { dir: string; base: string } {
		const index = path.lastIndexOf('/');
		return index < 0 ? { dir: '', base: path } : { dir: path.slice(0, index + 1), base: path.slice(index + 1) };
	}
</script>

{#if isLoading}
	<div class="flex items-center justify-center h-full">
		<LoadingSpinner size="lg" />
	</div>
{:else if failed}
	<div class="flex flex-col items-center justify-center h-full gap-2 text-slate-500 text-xs">
		<Icon name="lucide:file-x" class="w-8 h-8 opacity-40" />
		<span>This archive couldn't be read.</span>
	</div>
{:else if opened}
	{@const entry = opened}
	<div class="flex flex-col h-full bg-white dark:bg-slate-950">
		<div class="flex items-center gap-2 h-9 px-2 border-b border-slate-200 dark:border-slate-800 flex-shrink-0 min-w-0">
			<button
				type="button"
				class="inline-flex items-center justify-center w-7 h-7 rounded-md text-slate-500 hover:text-slate-900 dark:hover:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800"
				aria-label="Back to the archive"
				title="Back to the archive"
				onclick={() => (opened = null)}
			>
				<Icon name="lucide:arrow-left" class="w-4 h-4" />
			</button>
			<Icon name={getFileIcon(splitPath(entry.name).base)} class="w-4 h-4 flex-shrink-0" />
			<span class="min-w-0 flex-1 truncate font-mono text-xs text-slate-700 dark:text-slate-300" title={entry.name}>{entry.name}</span>
			<span class="flex-shrink-0 text-xs tabular-nums text-slate-500">{formatFileSize(entry.size)}</span>
		</div>
		<div class="flex-1 min-h-0">
			{#key entry.name}
				<MediaPreview
					fileName={splitPath(entry.name).base}
					filePath={`${fileName}/${entry.name}`}
					loadBlob={() => extractEntry(entry)}
					textPreview
				/>
			{/key}
		</div>
	</div>
{:else}
	<div class="flex flex-col h-full bg-white dark:bg-slate-950">
		<div class="flex flex-wrap items-center gap-x-3 gap-y-2 px-3 py-2 border-b border-slate-200 dark:border-slate-800 flex-shrink-0">
			<span class="text-xs text-slate-600 dark:text-slate-300 whitespace-nowrap">
				{entries.length.toLocaleString()} {entries.length === 1 ? 'file' : 'files'} · {formatFileSize(totalSize)}
			</span>
			<div class="relative ml-auto w-full min-w-0 max-w-56 basis-40 grow">
				<Icon name="lucide:search" class="absolute left-2 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-slate-400" />
				<input
					type="search"
					bind:value={query}
					placeholder="Filter files"
					class="w-full h-7 pl-7 pr-2 text-xs rounded-md bg-slate-100 dark:bg-slate-900 border border-transparent focus:border-violet-500 outline-none text-slate-800 dark:text-slate-200"
				/>
			</div>
		</div>
		<div class="flex-1 overflow-auto">
			{#if filtered.length === 0}
				<div class="p-6 text-center text-xs text-slate-500">{entries.length === 0 ? 'This archive is empty.' : 'No files match.'}</div>
			{:else}
				<ul class="py-1 m-0 list-none p-0">
					{#each filtered.slice(0, MAX_ROWS) as entry (entry.name)}
						{@const parts = splitPath(entry.name)}
						<li>
							<button
								type="button"
								class="w-full flex items-center gap-2 px-3 py-1 text-left text-xs hover:bg-slate-50 dark:hover:bg-slate-900"
								title={entry.name}
								onclick={() => (opened = entry)}
							>
								<Icon name={getFileIcon(parts.base)} class="w-4 h-4 flex-shrink-0" />
								<span class="min-w-0 flex-1 truncate font-mono">
									<span class="text-slate-400 dark:text-slate-500">{parts.dir}</span><span class="text-slate-800 dark:text-slate-200">{parts.base}</span>
								</span>
								<span class="flex-shrink-0 tabular-nums text-slate-500">{entry.size >= 0 ? formatFileSize(entry.size) : ''}</span>
							</button>
						</li>
					{/each}
				</ul>
				{#if filtered.length > MAX_ROWS}
					<div class="px-3 pb-3 text-xs text-slate-500">
						{(filtered.length - MAX_ROWS).toLocaleString()} more — filter to find them.
					</div>
				{/if}
			{/if}
		</div>
	</div>
{/if}
