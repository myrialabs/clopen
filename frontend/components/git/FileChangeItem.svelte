<script lang="ts">
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import PathLabel from './PathLabel.svelte';
	import RowActions from '$frontend/components/common/overlay/RowActions.svelte';
	import { getFileIcon } from '$frontend/utils/file-icon-mappings';
	import { getGitStatusLabel, getGitStatusColor } from '$frontend/utils/git-status';
	import type { GitFileChange } from '$shared/types/git';
	import type { IconName } from '$shared/types/ui/icons';
	import { revealFile } from '$frontend/stores/ui/file-peek.svelte';
	import { projectState } from '$frontend/stores/core/projects.svelte';
	import { aiMarkerState, aiMarkerTooltip } from '$frontend/utils/ai-change-marker';
	import { toAbsolutePath } from '$frontend/utils/ai-change-index';
	import { openAiChanges } from '$frontend/stores/ui/ai-changes-modal.svelte';
	import { captureToChat } from '$frontend/services/chat/mentions';
	import { rowContextMenu, type RowAction } from '$frontend/stores/ui/row-menu.svelte';
	import { copyText } from '$frontend/utils/clipboard';
	import { showInfo } from '$frontend/stores/ui/notification.svelte';
	import { blameAction, historyAction, ignoreMenuAction } from '$frontend/services/git/path-actions';

	interface Props {
		file: GitFileChange;
		section: 'staged' | 'unstaged' | 'untracked' | 'conflicted';
		isActive?: boolean;
		onStage?: (path: string) => void;
		onUnstage?: (path: string) => void;
		onDiscard?: (path: string) => void;
		onViewDiff?: (file: GitFileChange, section: string) => void;
		onResolve?: (path: string) => void;
		/** The path was ignored or untracked from the row's menu. */
		onIgnored?: (path: string) => void;
	}

	const { file, section, isActive = false, onStage, onUnstage, onDiscard, onViewDiff, onResolve, onIgnored }: Props = $props();

	const statusCode = $derived(section === 'staged' ? file.indexStatus : file.workingStatus);
	const statusLabel = $derived(getGitStatusLabel(statusCode));
	const statusColor = $derived(getGitStatusColor(statusCode));
	const fileName = $derived(file.path.replace(/[\\/]$/, '').split(/[\\/]/).pop() || file.path);
	const fileIcon = $derived(getFileIcon(fileName) as IconName);

	// AI changes indicator — file.path is relative with forward slashes, and every
	// lookup key in the app is absolute, so the join goes through the same helper
	// the store indexes with.
	const absolutePath = $derived.by(() => {
		const base = projectState.currentProject?.path;
		return base ? toAbsolutePath(base, file.path) : '';
	});
	const aiMarker = $derived(absolutePath ? aiMarkerState(absolutePath) : null);

	// The file's diff into the open chat's message box, the way `@` → Git changes would.
	function mentionInChat() {
		void captureToChat('git-file', { path: file.path, staged: section === 'staged', untracked: section === 'untracked' });
	}

	function openInFilesPanel() {
		const basePath = projectState.currentProject?.path;
		if (!basePath) return;
		const separator = basePath.includes('\\') ? '\\' : '/';
		revealFile(`${basePath}${separator}${file.path}`);
	}

	async function copyPath(path: string) {
		if (await copyText(path)) showInfo('Copied', `"${path}" copied to clipboard`);
	}

	// One list: the row shows what fits, ⋯ and right-click show all of it.
	const actions = $derived.by<RowAction[]>(() => {
		const list: RowAction[] = [];
		if (section !== 'conflicted') {
			list.push({ id: 'mention', label: 'Mention in chat', icon: 'lucide:at-sign', run: mentionInChat });
		}
		if (statusCode !== 'D') {
			list.push({ id: 'reveal', label: 'Open in Files', icon: 'lucide:file-symlink', run: openInFilesPanel });
		}
		if (absolutePath) {
			list.push({ id: 'copy-path', label: 'Copy path', icon: 'lucide:copy', run: () => void copyPath(absolutePath), menuOnly: true });
		}
		list.push({ id: 'copy-relative-path', label: 'Copy relative path', icon: 'lucide:copy', run: () => void copyPath(file.path), menuOnly: true });
		const projectId = projectState.currentProject?.id;
		// Not on a deletion: a staged `D` is a path already out of the index —
		// "Stop tracking & ignore" itself leaves one — and an unstaged `D` is
		// gone from disk, so there is nothing left to ignore or untrack.
		if (projectId && onIgnored && section !== 'conflicted' && statusCode !== 'D') {
			// Anything but a new file is in the index, and a rule alone would
			// not stop git from tracking it.
			const target = { projectId, path: file.path, isDirectory: false };
			list.push(ignoreMenuAction(
				{ ...target, tracked: statusCode !== '?' },
				{ onDone: () => onIgnored(file.path), withParentFolder: statusCode === '?' }
			));
		}
		// A file that is new in this change has no history yet.
		if (projectId && statusCode !== '?' && statusCode !== 'A' && section !== 'conflicted') {
			const target = { projectId, path: file.path, isDirectory: false };
			list.push(historyAction(target));
			if (statusCode !== 'D') list.push(blameAction(target));
		}
		if (section === 'staged') {
			list.push({ id: 'unstage', label: 'Unstage', icon: 'lucide:minus', tone: 'red', primary: true, run: () => onUnstage?.(file.path) });
		} else if (section === 'unstaged' || section === 'untracked') {
			list.push({ id: 'discard', label: 'Discard Changes', icon: 'lucide:undo-2', tone: 'red', danger: true, run: () => onDiscard?.(file.path) });
			list.push({ id: 'stage', label: 'Stage Changes', icon: 'lucide:plus', tone: 'emerald', primary: true, run: () => onStage?.(file.path) });
		} else {
			list.push({ id: 'resolve', label: 'Resolve Conflict', icon: 'lucide:wrench', primary: true, run: () => onResolve?.(file.path) });
		}
		return list;
	});
</script>

<div
	class="group flex items-center gap-1.5 py-1.5 px-2 rounded-md cursor-pointer transition-colors
		{isActive
			? 'bg-violet-500/10 dark:bg-violet-500/15 text-slate-900 dark:text-slate-100'
			: 'hover:bg-slate-100 dark:hover:bg-slate-800/60 text-slate-700 dark:text-slate-300'}"
	role="button"
	tabindex="0"
	onclick={() => onViewDiff?.(file, section)}
	onkeydown={(e) => e.key === 'Enter' && onViewDiff?.(file, section)}
	oncontextmenu={(e) => rowContextMenu(e, actions, fileName)}
	title={file.path}
>
	<!-- File icon -->
	<Icon name={fileIcon} class="w-4 h-4 shrink-0" />

	<PathLabel path={file.path} />

	<!-- Status badge + AI dot -->
	<span class="flex items-center gap-1 shrink-0">
		{#if aiMarker}
			<button
				type="button"
				class="w-1.5 h-1.5 rounded-full border-none p-0 cursor-pointer {aiMarker === 'live'
					? 'bg-violet-500 dark:bg-violet-400'
					: 'bg-violet-500/30 dark:bg-violet-400/30'}"
				title={aiMarkerTooltip(absolutePath)}
				onclick={(e) => { e.stopPropagation(); openAiChanges(absolutePath); }}
				aria-label="Review this chat's changes to this file"
			></button>
		{/if}
		<span class="w-4 text-center text-sm font-bold {statusColor} shrink-0">{statusLabel}</span>
	</span>

	<RowActions {actions} title={fileName} />
</div>
