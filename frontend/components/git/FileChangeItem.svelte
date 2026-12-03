<script lang="ts">
	import Icon from '$frontend/components/common/display/Icon.svelte';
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

	interface Props {
		file: GitFileChange;
		section: 'staged' | 'unstaged' | 'untracked' | 'conflicted';
		isActive?: boolean;
		onStage?: (path: string) => void;
		onUnstage?: (path: string) => void;
		onDiscard?: (path: string) => void;
		onViewDiff?: (file: GitFileChange, section: string) => void;
		onResolve?: (path: string) => void;
	}

	const { file, section, isActive = false, onStage, onUnstage, onDiscard, onViewDiff, onResolve }: Props = $props();

	const statusCode = $derived(section === 'staged' ? file.indexStatus : file.workingStatus);
	const statusLabel = $derived(getGitStatusLabel(statusCode));
	const statusColor = $derived(getGitStatusColor(statusCode));
	const fileName = $derived(file.path.split(/[\\/]/).pop() || file.path);
	const dirPath = $derived(() => {
		const parts = file.path.split(/[\\/]/);
		parts.pop();
		return parts.join('/');
	});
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
	function mentionInChat(e: MouseEvent) {
		e.stopPropagation();
		void captureToChat('git-file', { path: file.path, staged: section === 'staged', untracked: section === 'untracked' });
	}

	function openInFilesPanel(e: MouseEvent) {
		e.stopPropagation();
		const basePath = projectState.currentProject?.path;
		if (!basePath) return;
		const separator = basePath.includes('\\') ? '\\' : '/';
		revealFile(`${basePath}${separator}${file.path}`);
	}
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
	title={file.path}
>
	<!-- File icon -->
	<Icon name={fileIcon} class="w-4 h-4 shrink-0" />

	<!-- File name + dir path grouped like native Git UIs -->
	<div class="flex items-baseline gap-1.5 min-w-0 flex-1">
		<span class="text-sm font-medium truncate">{fileName}</span>
		{#if dirPath()}
			<span
				class="text-2xs text-slate-400 dark:text-slate-500 truncate min-w-0"
				dir="rtl"
			>{dirPath()}</span>
		{/if}
	</div>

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

	<!-- Actions - always visible -->
	<div class="flex items-center gap-0.5 shrink-0">
		{#if section !== 'conflicted'}
			<button
				type="button"
				class="flex items-center justify-center w-6 h-6 rounded-md text-slate-400 hover:bg-violet-500/10 hover:text-violet-500 transition-colors bg-transparent border-none cursor-pointer"
				onclick={mentionInChat}
				title="Mention in chat"
			>
				<Icon name="lucide:at-sign" class="w-3.5 h-3.5" />
			</button>
		{/if}
		{#if statusCode !== 'D'}
			<button
				type="button"
				class="flex items-center justify-center w-6 h-6 rounded-md text-slate-400 hover:bg-violet-500/10 hover:text-violet-500 transition-colors bg-transparent border-none cursor-pointer"
				onclick={openInFilesPanel}
				title="Open in Files"
			>
				<Icon name="lucide:file-symlink" class="w-3.5 h-3.5" />
			</button>
		{/if}
		{#if section === 'staged'}
			<button
				type="button"
				class="flex items-center justify-center w-6 h-6 rounded-md text-slate-400 hover:bg-red-500/10 hover:text-red-500 transition-colors bg-transparent border-none cursor-pointer"
				onclick={(e) => { e.stopPropagation(); onUnstage?.(file.path); }}
				title="Unstage"
			>
				<Icon name="lucide:minus" class="w-3.5 h-3.5" />
			</button>
		{:else if section === 'unstaged' || section === 'untracked'}
			<button
				type="button"
				class="flex items-center justify-center w-6 h-6 rounded-md text-slate-400 hover:bg-red-500/10 hover:text-red-500 transition-colors bg-transparent border-none cursor-pointer"
				onclick={(e) => { e.stopPropagation(); onDiscard?.(file.path); }}
				title="Discard Changes"
			>
				<Icon name="lucide:undo-2" class="w-3.5 h-3.5" />
			</button>
			<button
				type="button"
				class="flex items-center justify-center w-6 h-6 rounded-md text-slate-400 hover:bg-emerald-500/10 hover:text-emerald-500 transition-colors bg-transparent border-none cursor-pointer"
				onclick={(e) => { e.stopPropagation(); onStage?.(file.path); }}
				title="Stage Changes"
			>
				<Icon name="lucide:plus" class="w-3.5 h-3.5" />
			</button>
		{:else if section === 'conflicted'}
			<button
				type="button"
				class="flex items-center justify-center w-6 h-6 rounded-md text-slate-400 hover:bg-violet-500/10 hover:text-violet-500 transition-colors bg-transparent border-none cursor-pointer"
				onclick={(e) => { e.stopPropagation(); onResolve?.(file.path); }}
				title="Resolve Conflict"
			>
				<Icon name="lucide:wrench" class="w-3.5 h-3.5" />
			</button>
		{/if}
	</div>
</div>
