<script lang="ts">
	import type { FileNode as FileNodeType } from '$shared/types/filesystem';
	import FileNode from './FileNode.svelte';
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import type { IconName } from '$shared/types/ui/icons';
	import { getFileIcon } from '$frontend/utils/file-icon-mappings';
	import { getFolderIcon } from '$frontend/utils/folder-icon-mappings';
	import { getGitStatusColor, getGitStatusBadgeLabel, getGitStatusLabel } from '$frontend/utils/git-status';
	import { aiMarkerState, aiMarkerTooltip } from '$frontend/utils/ai-change-marker';
	import { openAiChanges } from '$frontend/stores/ui/ai-changes-modal.svelte';
	import { onMount, tick } from 'svelte';
	import { isLocalConnection, isMac, isWindows, isLinux, getExplorerShortcutLabels } from '$frontend/utils/platform';
	import { ignoredPathsState } from '$frontend/stores/features/ignored-paths.svelte';
	import { gitStatusState } from '$frontend/stores/features/git-status.svelte';
	import { openIgnoreChoices, readFilesGitInfo, stopIgnoring, stopTracking, type FilesGitInfo } from '$frontend/services/git/path-actions';
	import { isExtractableArchive } from '$frontend/utils/archive';

	// OS-aware shortcut hint (Delete on Windows/Linux, Delete/Backspace on
	// macOS) carried on the Delete row's tooltip and accessible name, matching
	// what the keyboard handler actually listens for. Cut/Copy/Paste rows
	// intentionally show plain labels without shortcut text.
	const explorerKeys = getExplorerShortcutLabels();

	const {
		file,
		isSelected = false,
		isExpanded = false,
		isModified = false,
		openMenuPath = null,
		depth = 0,
		onSelect,
		onAction,
		onToggle,
		onMenuToggle,
		expandedFolders,
		hasClipboard = false,
		canPaste = false,
		cutPaths = new Set<string>(),
		modifiedFiles = new Set<string>(),
		activeFilePath = null,
		gitStatusMap = new Map<string, string>(),
		gitFolderStatusMap = new Map<string, string>(),
		selectedPaths = new Set<string>(),
		cursorPath = null,
		onClick,
		onNodeDragStart,
		onNodeDragOver,
		onNodeDragLeave,
		onNodeDrop,
		onNodeDragEnd,
		dropTargetPath = null,
		busyPaths = new Set<string>()
	}: {
		file: FileNodeType;
		isSelected?: boolean;
		isExpanded?: boolean;
		isModified?: boolean;
		openMenuPath?: string | null;
		depth?: number;
		onSelect?: (file: FileNodeType) => void;
		onAction?: (action: string, file: FileNodeType) => void;
		onToggle?: (folderPath: string) => void;
		onMenuToggle?: (filePath: string) => void;
		expandedFolders?: Set<string>;
		hasClipboard?: boolean;
		canPaste?: boolean;
		cutPaths?: Set<string>;
		modifiedFiles?: Set<string>;
		activeFilePath?: string | null;
		gitStatusMap?: Map<string, string>;
		gitFolderStatusMap?: Map<string, string>;
		selectedPaths?: Set<string>;
		/** Keyboard/mouse cursor row — owns the tree's primary highlight. */
		cursorPath?: string | null;
		onClick?: (file: FileNodeType, event: MouseEvent | KeyboardEvent) => void;
		onNodeDragStart?: (file: FileNodeType, event: DragEvent) => void;
		onNodeDragOver?: (file: FileNodeType, event: DragEvent) => void;
		onNodeDragLeave?: (file: FileNodeType, event: DragEvent) => void;
		onNodeDrop?: (file: FileNodeType, event: DragEvent) => void;
		onNodeDragEnd?: (file: FileNodeType, event: DragEvent) => void;
		dropTargetPath?: string | null;
		busyPaths?: Set<string>;
	} = $props();

	const revealLabel = $derived(
		isMac() ? 'Reveal in Finder' :
		isWindows() ? 'Show in Explorer' :
		isLinux() ? 'Show in Files' :
		'Show in File Manager'
	);

	const isIgnored = $derived(ignoredPathsState.set.has(file.path));

	const isBusy = $derived(busyPaths.has(file.path));

	// Multi-selection membership.
	const isInSelection = $derived(selectedPaths.has(file.path));

	// The tree shows exactly ONE primary highlight, and the cursor owns it as
	// soon as it moves. Keying this off activeFilePath alone left the strong
	// background on the previously opened file whenever the cursor moved
	// somewhere that opens no tab (a folder) or had not opened one yet, which
	// reads as a highlight left behind rather than a highlight that moved.
	// The cursor only fills when it is part of the selection: Ctrl+arrows and
	// Ctrl+click-to-deselect park it outside on purpose, and there the focus
	// ring marks it while the selection keeps the fill. With no cursor at all
	// — fresh load, cleared selection — the open file keeps the highlight.
	const isActiveFile = $derived(
		cursorPath !== null
			? file.path === cursorPath && (selectedPaths.size === 0 || isInSelection)
			: (activeFilePath ? file.path === activeFilePath : isSelected)
	);
	const isDropTarget = $derived(
		file.type === 'directory' && dropTargetPath !== null && dropTargetPath === file.path
	);
	// Cut-pending-paste feedback (visual only — drag & drop untouched).
	const isCut = $derived(cutPaths.has(file.path));

	// Compute if this node's menu is open
	const isMenuOpen = $derived(openMenuPath === file.path);

	// Check if any descendant is modified (for folder indicator)
	function hasModifiedDescendant(node: FileNodeType, mFiles: Set<string>): boolean {
		if (node.type !== 'directory' || !node.children) return false;
		for (const child of node.children) {
			if (mFiles.has(child.path)) return true;
			if (child.type === 'directory' && hasModifiedDescendant(child, mFiles)) return true;
		}
		return false;
	}
	const showModifiedIndicator = $derived(
		isModified || (file.type === 'directory' && hasModifiedDescendant(file, modifiedFiles))
	);

	// Git status code for this node — files lookup direct, folders use aggregated map
	const gitStatusCode = $derived(
		file.type === 'directory'
			? gitFolderStatusMap.get(file.path) || ''
			: gitStatusMap.get(file.path) || ''
	);
	const gitStatusLetter = $derived(
		gitStatusCode ? getGitStatusLabel(gitStatusCode) : ''
	);
	const gitStatusTextColor = $derived(
		gitStatusCode ? getGitStatusColor(gitStatusCode) : ''
	);
	const gitStatusTitle = $derived(
		gitStatusCode ? getGitStatusBadgeLabel(gitStatusCode) : ''
	);

	// AI changes indicator. Live while the change is still unstaged, dimmed once
	// it has been staged or committed — see utils/ai-change-marker.ts.
	const aiMarker = $derived(file.type === 'file' ? aiMarkerState(file.path) : null);

	let nodeElement: HTMLDivElement;
	let menuButtonElement: HTMLButtonElement;
	let menuElement: HTMLDivElement | null = $state(null);
	let menuStyle = $state('');

	// Responsive positioning for EVERY row: the menu is first placed at the
	// anchor point, then measured and fitted into the viewport on the next
	// frame — flipped above the clicked item when there is no room below,
	// shifted left when there is no room on the right, and clamped with a
	// margin otherwise. The old fixed 200px height guess underestimated the
	// real menu, so bottom rows rendered off-screen under the taskbar.
	async function fitMenuToViewport(anchorX: number, anchorY: number, alignRight: boolean): Promise<void> {
		await tick();
		const el = menuElement;
		if (!el) return;
		const margin = 8;
		const { width, height } = el.getBoundingClientRect();
		let x = alignRight ? anchorX - width : anchorX;
		let y = anchorY;
		// No room below → open above the clicked item.
		if (y + height > window.innerHeight - margin) {
			y = Math.max(margin, anchorY - height);
		}
		// No room on the right → open to the left of the click.
		if (x + width > window.innerWidth - margin) {
			x = Math.max(margin, anchorX - width);
		}
		if (x < margin) x = margin;
		menuStyle = `left: ${x}px; top: ${y}px;`;
	}

	function toggleMenu(event: Event) {
		event.stopPropagation();
		if (!isMenuOpen) {
			const rect = menuButtonElement.getBoundingClientRect();
			menuStyle = `left: ${rect.right}px; top: ${rect.bottom}px;`;
			menuAnchor = { x: rect.right, y: rect.bottom, alignRight: true };
			loadGitInfo();
			void fitMenuToViewport(rect.right, rect.bottom, true);
		}
		onMenuToggle?.(file.path);
	}

	function closeMenu() {
		onMenuToggle?.(file.path);
	}

	function getDisplayIcon(fileName: string, isDirectory: boolean): IconName {
		if (isDirectory) {
			return getFolderIcon(fileName, isExpanded);
		}
		
		return getFileIcon(fileName);
	}

	function handleClick(event: MouseEvent | KeyboardEvent) {
		if (isBusy) return;
		if (onClick) {
			onClick(file, event);
			return;
		}
		if (file.type === 'directory') {
			onToggle?.(file.path);
		} else {
			onSelect?.(file);
		}
	}

	function handleContextMenu(event: MouseEvent) {
		event.preventDefault();
		if (isBusy) return;
		if (!isMenuOpen) {
			menuStyle = `left: ${event.clientX}px; top: ${event.clientY}px;`;
			menuAnchor = { x: event.clientX, y: event.clientY, alignRight: false };
			loadGitInfo();
			void fitMenuToViewport(event.clientX, event.clientY, false);
		}
		onMenuToggle?.(file.path);
	}

	// The ignore actions depend on what git knows about the path — tracked?
	// ignored, and by which rule? — so they are read each time the menu opens.
	// 'loading' holds their place meanwhile; null hides them (no repo).
	let gitInfo = $state<FilesGitInfo | 'loading' | null>(null);
	let gitInfoToken = 0;
	// A path ignored by a global excludes file and not tracked has nothing to offer.
	const showGitActions = $derived(
		gitInfo === 'loading' || (!!gitInfo && (!gitInfo.ignoredBy || gitInfo.tracked || gitInfo.ignoredBy.removable))
	);
	let menuAnchor: { x: number; y: number; alignRight: boolean } | null = null;

	function loadGitInfo() {
		if (!gitStatusState.isRepo) {
			gitInfo = null;
			return;
		}
		const token = ++gitInfoToken;
		gitInfo = 'loading';
		void readFilesGitInfo(file).then((info) => {
			if (token !== gitInfoToken) return;
			gitInfo = info;
			// The rows that replace the placeholder can make the menu taller.
			if (menuAnchor) void fitMenuToViewport(menuAnchor.x, menuAnchor.y, menuAnchor.alignRight);
		});
	}

	// The choices (this path, any with this name, every *.ext, local only) open
	// as the Git panel's row menu where this menu stood, so both panels offer
	// the same ones.
	function openIgnoreMenu(event: Event, info: FilesGitInfo) {
		event.stopPropagation();
		const rect = menuElement?.getBoundingClientRect();
		closeMenu();
		openIgnoreChoices(info, file.name, rect?.left ?? 0, rect?.top ?? 0);
	}

	function runGitAction(event: Event, action: () => Promise<void>) {
		event.stopPropagation();
		closeMenu();
		void action();
	}

	function handleAction(action: string, event: Event) {
		event.stopPropagation();
		if (isBusy) return;
		onAction?.(action, file);
	}

	// Close menu when clicking outside
	onMount(() => {
		function handleClickOutside(event: MouseEvent) {
			if (isMenuOpen && nodeElement && !nodeElement.contains(event.target as Node)) {
				closeMenu();
			}
		}

		document.addEventListener('click', handleClickOutside);
		return () => {
			document.removeEventListener('click', handleClickOutside);
		};
	});
</script>

<!-- data-hoverable marks rows that actually carry a :hover background, so the
     keyboard-nav hover suppression in app.css cannot blank out a selected
     row's own background when the stale pointer happens to rest on it. -->
<div
	bind:this={nodeElement}
	data-path={file.path}
	data-hoverable={isActiveFile || isInSelection ? undefined : ''}
	class="group relative flex items-center space-x-2 px-2 py-1.5 rounded-md transition-colors {isActiveFile
		? 'bg-violet-500/10 dark:bg-violet-500/15 text-slate-900 dark:text-slate-100'
		: isInSelection
			? 'bg-violet-500/5 dark:bg-violet-500/10 text-slate-900 dark:text-slate-100'
			: 'hover:bg-slate-100/50 dark:hover:bg-slate-800/50'} {isDropTarget ? 'ring-2 ring-violet-500/60 ring-inset' : ''} {isCut ? 'opacity-50' : ''} {isBusy ? 'opacity-60 cursor-not-allowed pointer-events-none' : 'cursor-pointer'} focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-violet-500/60"
	class:selected={isActiveFile}
	class:directory={file.type === 'directory'}
	title={isCut ? `${file.name} (cut)` : file.name}
	style="padding-left: {(depth * 12 + 6) / 16}rem"
	aria-busy={isBusy ? 'true' : undefined}
	onclick={handleClick}
	oncontextmenu={handleContextMenu}
	onkeydown={(e) => {
		if (e.key === 'Enter' || e.key === ' ') {
			e.preventDefault();
			handleClick(e);
		}
	}}
	role="button"
	tabindex="0"
	aria-label="{file.type === 'directory' ? 'Folder' : 'File'}: {file.name}"
	draggable={onNodeDragStart && !isBusy ? true : undefined}
	ondragstart={onNodeDragStart && !isBusy ? (e) => onNodeDragStart(file, e) : undefined}
	ondragover={onNodeDragOver && !isBusy ? (e) => onNodeDragOver(file, e) : undefined}
	ondragleave={onNodeDragLeave && !isBusy ? (e) => onNodeDragLeave(file, e) : undefined}
	ondrop={onNodeDrop && !isBusy ? (e) => onNodeDrop(file, e) : undefined}
	ondragend={onNodeDragEnd && !isBusy ? (e) => onNodeDragEnd(file, e) : undefined}
>
	<!-- Expand/collapse arrow for directories -->
	{#if file.type === 'directory'}
		<span class="flex-shrink-0 w-4 h-4 flex items-center justify-center text-slate-400">
			{#if isExpanded}
				<Icon name="lucide:chevron-down" class="w-3 h-3" />
			{:else}
				<Icon name="lucide:chevron-right" class="w-3 h-3" />
			{/if}
		</span>
	{:else}
		<span class="w-4"></span>
	{/if}

	<!-- File/folder icon (or spinner while busy) -->
	<span class="flex-shrink-0 inline-flex items-center justify-center w-4 h-4">
		{#if isBusy}
			<span
				class="w-3.5 h-3.5 border-2 border-violet-500/30 border-t-violet-500 rounded-full animate-spin"
				title="Working…"
				aria-label="Working"
			></span>
		{:else}
			<Icon name={getDisplayIcon(file.name, file.type === 'directory')} class={isIgnored ? 'text-slate-300 dark:text-slate-600' : ''} />
		{/if}
	</span>

	<!-- File/folder name -->
	<span class="flex-1 text-sm font-medium truncate min-w-0 {isIgnored ? 'text-slate-300 dark:text-slate-600' : 'text-slate-700 dark:text-slate-300'}">
		{file.name}
	</span>

	<!-- Status indicators (unsaved dot + ai dot + git status letter) -->
	{#if showModifiedIndicator || aiMarker || gitStatusCode}
		<span class="flex items-center gap-1 flex-shrink-0 {isIgnored ? 'opacity-40' : ''}">
			{#if showModifiedIndicator}
				<span
					class="w-1.5 h-1.5 rounded-full bg-amber-500 dark:bg-amber-600"
					title="Unsaved changes"
				></span>
			{/if}
			{#if aiMarker}
				<button
					type="button"
					class="w-1.5 h-1.5 rounded-full border-none p-0 cursor-pointer {aiMarker === 'live'
						? 'bg-violet-500 dark:bg-violet-400'
						: 'bg-violet-500/30 dark:bg-violet-400/30'}"
					title={aiMarkerTooltip(file.path)}
					onclick={(e) => { e.stopPropagation(); openAiChanges(file.path); }}
					aria-label="Review this chat's changes to this file"
				></button>
			{/if}
			{#if gitStatusCode}
				<span
					class="text-xs font-bold {gitStatusTextColor}"
					title={gitStatusTitle}
				>{gitStatusLetter}</span>
			{/if}
		</span>
	{/if}

	<!-- Actions menu (always visible, triggered by click) -->
	<div class="flex-shrink-0">
		<div class="relative">
			<button
				bind:this={menuButtonElement}
				class="flex p-1.5 -my-1.5 text-slate-400 hover:text-slate-600 dark:hover:text-slate-300 transition-colors rounded-md hover:bg-slate-200/50 dark:hover:bg-slate-700/50 {isMenuOpen ? 'bg-slate-200/50 dark:bg-slate-700/50 text-slate-600 dark:text-slate-300' : ''}"
				onclick={toggleMenu}
				title="Actions"
				aria-label="File actions"
			>
				<Icon name="lucide:ellipsis" class="w-3 h-3" />
			</button>

			{#if isMenuOpen}
			<div
				bind:this={menuElement}
				role="menu"
				tabindex="-1"
				class="fixed bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg py-1 w-44 max-h-80 overflow-y-auto z-50 shadow-lg"
				style={menuStyle}
				onclick={(e) => e.stopPropagation()}
			>
				<!-- New File & New Folder (hanya untuk directory) -->
				{#if file.type === 'directory'}
					<button
						class="w-full px-3 py-1.5 text-xs text-left text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700 flex items-center gap-2"
						onclick={(e) => { handleAction('new-file', e); closeMenu(); }}
					>
						<Icon name="lucide:file-plus" class="w-3 h-3" />
						New File
					</button>

					<button
						class="w-full px-3 py-1.5 text-xs text-left text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700 flex items-center gap-2"
						onclick={(e) => { handleAction('new-folder', e); closeMenu(); }}
					>
						<Icon name="lucide:folder-plus" class="w-3 h-3" />
						New Folder
					</button>

					<button
						class="w-full px-3 py-1.5 text-xs text-left text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700 flex items-center gap-2"
						onclick={(e) => { handleAction('upload', e); closeMenu(); }}
					>
						<Icon name="lucide:upload" class="w-3 h-3" />
						Upload File...
					</button>

					<button
						class="w-full px-3 py-1.5 text-xs text-left text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700 flex items-center gap-2"
						onclick={(e) => { handleAction('find-in-folder', e); closeMenu(); }}
					>
						<Icon name="lucide:search" class="w-3 h-3" />
						Find in Folder
					</button>

					<div class="border-t border-slate-200 dark:border-slate-700 my-1"></div>
				{/if}

				<!-- Into the open chat's message box, the way `@` would -->
				<button
					class="w-full px-3 py-1.5 text-xs text-left text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700 flex items-center gap-2"
					onclick={(e) => { handleAction('mention-in-chat', e); closeMenu(); }}
				>
					<Icon name="lucide:at-sign" class="w-3 h-3" />
					Mention in chat
				</button>

				<div class="border-t border-slate-200 dark:border-slate-700 my-1"></div>

				<!-- Cut, Copy, Paste -->
				<button
					class="w-full px-3 py-1.5 text-xs text-left text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700 flex items-center gap-2"
					onclick={(e) => { handleAction('cut', e); closeMenu(); }}
					title="Cut"
				>
					<Icon name="lucide:scissors" class="w-3 h-3" />
					Cut
				</button>

				<button
					class="w-full px-3 py-1.5 text-xs text-left text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700 flex items-center gap-2"
					onclick={(e) => { handleAction('copy', e); closeMenu(); }}
					title="Copy"
				>
					<Icon name="lucide:copy" class="w-3 h-3" />
					Copy
				</button>

				{#if file.type === 'directory' && canPaste}
					<button
						class="w-full px-3 py-1.5 text-xs text-left text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700 flex items-center gap-2"
						onclick={(e) => { handleAction('paste', e); closeMenu(); }}
						title={hasClipboard ? 'Paste' : 'Paste from system clipboard'}
					>
						<Icon name="lucide:clipboard" class="w-3 h-3" />
						Paste
					</button>
				{/if}

				<button
					class="w-full px-3 py-1.5 text-xs text-left text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700 flex items-center gap-2"
					onclick={(e) => { handleAction('select-all', e); closeMenu(); }}
					title="Select All"
				>
					<Icon name="lucide:text-select" class="w-3 h-3" />
					Select All
				</button>

				<div class="border-t border-slate-200 dark:border-slate-700 my-1"></div>

				<!-- Copy Path, Copy Relative Path -->
				<button
					class="w-full px-3 py-1.5 text-xs text-left text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700 flex items-center gap-2"
					onclick={(e) => { handleAction('copy-path', e); closeMenu(); }}
				>
					<Icon name="lucide:copy" class="w-3 h-3" />
					Copy Path
				</button>

				<button
					class="w-full px-3 py-1.5 text-xs text-left text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700 flex items-center gap-2"
					onclick={(e) => { handleAction('copy-relative-path', e); closeMenu(); }}
				>
					<Icon name="lucide:link" class="w-3 h-3" />
					Copy Relative Path
				</button>

				{#if isLocalConnection()}
				<button
					class="w-full px-3 py-1.5 text-xs text-left text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700 flex items-center gap-2"
					onclick={(e) => { handleAction('reveal-in-file-manager', e); closeMenu(); }}
				>
					<Icon name="lucide:folder-open" class="w-3 h-3" />
					{revealLabel}
				</button>
			{/if}

				{#if gitInfo && showGitActions}
					<div class="border-t border-slate-200 dark:border-slate-700 my-1"></div>

					<!-- Ignore actions — see services/git/path-actions -->
					{#if gitInfo === 'loading'}
						<div class="w-full px-3 py-1.5 text-xs text-slate-400 dark:text-slate-500 flex items-center gap-2" aria-live="polite">
							<Icon name="lucide:loader-circle" class="w-3 h-3 animate-spin" />
							Checking git…
						</div>
					{:else}
						{@const info = gitInfo}
						{#if !info.ignoredBy}
							<button
								class="w-full px-3 py-1.5 text-xs text-left text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700 flex items-center gap-2"
								onclick={(e) => openIgnoreMenu(e, info)}
								aria-haspopup="menu"
								title={info.tracked ? 'Git tracks this path: a rule alone would not stop that' : undefined}
							>
								<Icon name="lucide:eye-off" class="w-3 h-3" />
								<span class="flex-1">{info.tracked ? 'Stop tracking & ignore' : 'Add to .gitignore'}</span>
								<Icon name="lucide:chevron-right" class="w-3 h-3 text-slate-400" />
							</button>
						{:else}
							{@const rule = info.ignoredBy}
							{#if info.tracked}
								<button
									class="w-full px-3 py-1.5 text-xs text-left text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700 flex items-center gap-2"
									onclick={(e) => runGitAction(e, () => stopTracking(info.target))}
									title="Ignored by {rule.source}:{rule.line}, but git still tracks it"
								>
									<Icon name="lucide:eye-off" class="w-3 h-3" />
									Stop tracking
								</button>
							{/if}
							{#if rule.removable}
								<button
									class="w-full px-3 py-1.5 text-xs text-left text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700 flex items-center gap-2"
									onclick={(e) => runGitAction(e, () => stopIgnoring(info.target))}
									title="Remove “{rule.pattern}” from {rule.source}:{rule.line} — anything else it matches is no longer ignored either"
								>
									<Icon name="lucide:eye" class="w-3 h-3" />
									<span class="flex-1 truncate">Stop ignoring</span>
									<span class="max-w-[45%] truncate font-mono text-3xs text-slate-400">{rule.pattern}</span>
								</button>
							{/if}
						{/if}
					{/if}
				{/if}

				<div class="border-t border-slate-200 dark:border-slate-700 my-1"></div>

				<!-- Download (files only) -->
				{#if file.type === 'file'}
					<button
						class="w-full px-3 py-1.5 text-xs text-left text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700 flex items-center gap-2"
						onclick={(e) => { handleAction('download', e); closeMenu(); }}
					>
						<Icon name="lucide:download" class="w-3 h-3" />
						Download File
					</button>

					<button
						class="w-full px-3 py-1.5 text-xs text-left text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700 flex items-center gap-2"
						onclick={(e) => { handleAction('share', e); closeMenu(); }}
					>
						<Icon name="lucide:share-2" class="w-3 h-3" />
						Share Link…
					</button>
				{/if}

				<!-- Archive actions -->
				<button
					class="w-full px-3 py-1.5 text-xs text-left text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700 flex items-center gap-2"
					onclick={(e) => { handleAction('zip', e); closeMenu(); }}
				>
					<Icon name="lucide:file-archive" class="w-3 h-3" />
					Compress…
				</button>

				{#if file.type === 'file' && isExtractableArchive(file.name)}
					<button
						class="w-full px-3 py-1.5 text-xs text-left text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700 flex items-center gap-2"
						onclick={(e) => { handleAction('extract', e); closeMenu(); }}
					>
						<Icon name="lucide:archive-restore" class="w-3 h-3" />
						Extract Here
					</button>
				{/if}

				<div class="border-t border-slate-200 dark:border-slate-700 my-1"></div>

				<!-- Duplicate, Rename, Delete -->
				<button
					class="w-full px-3 py-1.5 text-xs text-left text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700 flex items-center gap-2"
					onclick={(e) => { handleAction('duplicate', e); closeMenu(); }}
				>
					<Icon name="lucide:copy-plus" class="w-3 h-3" />
					Duplicate
				</button>

				<button
					class="w-full px-3 py-1.5 text-xs text-left text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700 flex items-center gap-2"
					onclick={(e) => { handleAction('rename', e); closeMenu(); }}
				>
					<Icon name="lucide:pencil" class="w-3 h-3" />
					Rename
				</button>

				<button
					class="w-full px-3 py-1.5 text-xs text-left text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-900/20 flex items-center gap-2"
					onclick={(e) => { handleAction('delete', e); closeMenu(); }}
					title={`Delete (${explorerKeys.deleteKey})`}
					aria-label={`Delete (${explorerKeys.deleteKey})`}
				>
					<Icon name="lucide:trash-2" class="w-3 h-3" />
					<span class="flex-1">Delete</span>
				</button>
			</div>
			{/if}
		</div>
	</div>
</div>

<!-- Show children if directory is expanded -->
{#if file.type === 'directory' && isExpanded && file.children}
	{#each file.children as child (child.path)}
		<FileNode
			file={child}
			isSelected={false}
			isExpanded={expandedFolders?.has(child.path) || false}
			isModified={modifiedFiles.has(child.path)}
			{openMenuPath}
			depth={depth + 1}
			{onSelect}
			{onAction}
			{onToggle}
			{onMenuToggle}
			{expandedFolders}
			{hasClipboard}
			{canPaste}
			{cutPaths}
			{modifiedFiles}
			{activeFilePath}
			{gitStatusMap}
			{gitFolderStatusMap}
			{selectedPaths}
			{cursorPath}
			{onClick}
			{onNodeDragStart}
			{onNodeDragOver}
			{onNodeDragLeave}
			{onNodeDrop}
			{onNodeDragEnd}
			{dropTargetPath}
			{busyPaths}
		/>
	{/each}
{/if}
