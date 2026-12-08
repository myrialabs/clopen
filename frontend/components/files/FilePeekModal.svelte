<script lang="ts">
	// Transient single-file viewer shown as a modal when a file link is activated
	// while the Files panel isn't part of the layout. Deliberately lightweight —
	// no tree, no tabs, no panel header — just the clicked file, viewable and
	// editable (Ctrl+S / the FileViewer toolbar save through to disk). Uses the
	// shared Modal so it goes fullscreen on small screens, like Settings.
	import Modal from '$frontend/components/common/overlay/Modal.svelte';
	import FileViewer from '$frontend/components/files/FileViewer.svelte';
	import { projectState } from '$frontend/stores/core/projects.svelte';
	import { filePeekState, closeFilePeek } from '$frontend/stores/ui/file-peek.svelte';
	import ws from '$frontend/utils/ws';
	import type { FileNode } from '$shared/types/filesystem';
	import { stripArchiveExtension } from '$frontend/utils/archive';
	import { addNotification } from '$frontend/stores/ui/notification.svelte';
	import { showConfirm } from '$frontend/stores/ui/dialog.svelte';
	import { debug } from '$shared/utils/logger';

	const projectPath = $derived(projectState.currentProject?.path || '');
	const projectId = $derived(projectState.currentProject?.id || '');

	let file = $state<FileNode | null>(null);
	let content = $state('');
	let savedContent = $state('');
	// What the editor holds now — edits included — so closing can tell what would be lost.
	let currentContent = $state('');
	let isLoading = $state(false);
	let isBinary = $state(false);
	let mimeType = $state<string | undefined>(undefined);
	let loadError = $state('');
	// Disk mtime the loaded content is based on — passed to write-file as an
	// optimistic-concurrency token so a save can't clobber a newer on-disk copy.
	let savedMtime = $state<string | undefined>(undefined);

	// Load the target file whenever the peek path changes. A token guards against
	// a slow load resolving after the user already peeked a different file.
	let loadToken = 0;
	$effect(() => {
		const path = filePeekState.path;
		if (!path) {
			file = null;
			content = '';
			savedContent = '';
			currentContent = '';
			isBinary = false;
			mimeType = undefined;
			loadError = '';
			savedMtime = undefined;
			return;
		}
		const token = ++loadToken;
		void loadFile(path, token);
	});

	async function loadFile(path: string, token: number) {
		isLoading = true;
		loadError = '';
		// Show the file's identity (and with it the header that carries Close) right
		// away — the viewer renders an empty-state placeholder while `file` is null,
		// and now that the modal has no chrome of its own that placeholder would be
		// the only thing on screen until the read lands. Drop the previous file's
		// text at the same time so nothing stale is ever attributed to this path.
		content = '';
		savedContent = '';
		currentContent = '';
		file = {
			name: path.split(/[\\/]/).pop() || path,
			path,
			type: 'file',
			size: 0,
			modified: new Date()
		};
		try {
			const data = await ws.http('files:read-file', { file_path: path });
			if (token !== loadToken) return; // superseded by a newer peek
			const text = data.content || '';
			content = text;
			savedContent = text;
			currentContent = text;
			isBinary = data.isBinary || false;
			mimeType = data.mimeType;
			savedMtime = data.modified;
			file = {
				name: path.split(/[\\/]/).pop() || path,
				path,
				type: 'file',
				size: typeof data.size === 'number' ? data.size : 0,
				modified: data.modified ? new Date(data.modified) : new Date()
			};
		} catch (err) {
			if (token !== loadToken) return;
			loadError = err instanceof Error ? err.message : 'Failed to open file';
			file = null;
		} finally {
			if (token === loadToken) isLoading = false;
		}
	}

	/** Extract an archive into a new folder beside it, named after it. */
	async function handleExtract(archive: FileNode) {
		const separator = archive.path.includes('\\') ? '\\' : '/';
		const parent = archive.path.slice(0, archive.path.lastIndexOf(separator));
		const baseName = stripArchiveExtension(archive.name) || 'extracted';
		try {
			const siblings = await ws.http('files:list-directory', { dir_path: parent });
			const taken = new Set(siblings.map((entry) => entry.name));
			let name = baseName;
			for (let counter = 1; taken.has(name); counter++) name = `${baseName} (${counter})`;
			await ws.http('files:extract', { archivePath: archive.path, targetDir: `${parent}${separator}${name}` }, 300_000);
			addNotification({ type: 'success', title: 'Extracted', message: `Extracted "${archive.name}" to "${name}".` });
		} catch (error) {
			debug.error('file', 'Failed to extract archive:', error);
			addNotification({ type: 'error', title: 'Extract Failed', message: error instanceof Error ? error.message : 'Extract failed' });
		}
	}

	/**
	 * The peek has no tabs to keep an unsaved buffer in: closing it drops the
	 * edits, so a dirty buffer asks first, as closing a Files tab does.
	 */
	async function requestClose() {
		if (currentContent !== savedContent && file) {
			const confirmed = await showConfirm({
				title: 'Unsaved Changes',
				message: `"${file.name}" has unsaved changes. Discard changes?`,
				type: 'warning',
				confirmText: 'Discard',
				cancelText: 'Cancel'
			});
			if (!confirmed) return;
		}
		closeFilePeek();
	}

	async function handleSave(filePath: string, newContent: string) {
		const res = await ws.http('files:write-file', {
			filePath,
			content: newContent,
			baseModified: savedMtime
		});
		savedContent = newContent;
		savedMtime = res?.modified;
	}
</script>

<Modal
	isOpen={!!filePeekState.path}
	onClose={requestClose}
	bare
	mobileFullscreen
	ariaLabelledBy="file-peek-title"
	className="flex flex-col w-full max-w-5xl h-[85dvh] bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-xl overflow-hidden shadow-2xl"
>
	{#snippet children()}
		<!-- Body: the clicked file, viewable + editable. FileViewer's own header is
		     the only header — it already shows the file identity and carries the
		     toolbar, so it hosts the close button too (passed as `onClose`). -->
		<div class="flex-1 min-h-0">
			{#if loadError}
				<div
					class="h-full flex items-center justify-center p-6 text-center text-sm text-red-600 dark:text-red-400"
				>
					{loadError}
				</div>
			{:else}
				<FileViewer
					{file}
					{content}
					{savedContent}
					{isLoading}
					error=""
					onSave={handleSave}
					{isBinary}
					{mimeType}
					{projectPath}
					{projectId}
					onContentChange={(next) => { currentContent = next; }}
					onClose={requestClose}
					onExtract={handleExtract}
					titleId="file-peek-title"
				/>
			{/if}
		</div>
	{/snippet}
</Modal>
