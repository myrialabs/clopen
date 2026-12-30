<script lang="ts">
	import { rem } from '$frontend/utils/rem';
	import SearchField from '$frontend/components/common/form/SearchField.svelte';
	import { onMount, untrack } from 'svelte';
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import { viewport } from '$frontend/stores/ui/viewport.svelte';
	import { folderOf } from '$frontend/components/common/editor/header-layout';
	import Modal from '$frontend/components/common/overlay/Modal.svelte';
	import Dialog from '$frontend/components/common/overlay/Dialog.svelte';
	import MenuSurface from '$frontend/components/common/overlay/MenuSurface.svelte';
	import RowActions from '$frontend/components/common/overlay/RowActions.svelte';
	import PathLabel from '$frontend/components/git/PathLabel.svelte';
	import { rowContextMenu, type RowAction } from '$frontend/stores/ui/row-menu.svelte';
	import { copyText } from '$frontend/utils/clipboard';
	import { projectState } from '$frontend/stores/core/projects.svelte';
	import { currentScopeKey } from '$frontend/stores/features/worktrees.svelte';
	import { showCopied, showError as notifyError, showInfo, showSuccess, showWarning } from '$frontend/stores/ui/notification.svelte';
	import { debug } from '$shared/utils/logger';
	import { scale } from 'svelte/transition';
	import { cubicOut } from 'svelte/easing';
	import { clickOutside } from '$frontend/utils/click-outside';
	import ws, { onWsReconnect } from '$frontend/utils/ws';
	import { loadGitStatus, noteGitStatusChange } from '$frontend/stores/features/git-status.svelte';
	import { acquireFileWatch } from '$frontend/utils/file-watch';
	import { getFileIcon } from '$frontend/utils/file-icon-mappings';
	import { isPreviewableFile, isBinaryFile } from '$frontend/utils/file-type';
	import { getGitStatusLabel, getGitStatusColor } from '$frontend/utils/git-status';
	import { chatService } from '$frontend/services/chat/chat.service';
	import { showPanel } from '$frontend/stores/ui/workspace.svelte';
	import {
		gitDraft,
		setGitSnapshotProvider,
		captureActiveGitUiState,
		loadGitUiState,
		markGitUiDirty,
		getCommitDraft,
		setCommitDraft,
		hasCommitDraft,
		getGitOps,
		getGitOpTarget,
		getGitBusyReason,
		runGitOp,
		initGitOpSync,
		syncGitOpStates,
		type GitOpFlags,
		type GitUiState,
		type GitActiveDiff
	} from '$frontend/stores/features/git-workspace.svelte';
	import { beginPanelLoad } from '$frontend/stores/ui/project-workspace.svelte';
	import { detectLanguageFromFilename } from '$frontend/components/common/editor/monaco-languages';
	import type { IconName } from '$shared/types/ui/icons';
	import type {
		GitStatus,
		GitBranch,
		GitBranchInfo,
		GitFileChange,
		GitFileDiff,
		GitCommit,
		GitConflictFile,
		GitConflictResolution,
		GitPushTarget,
		GitOperationState,
		GitReflogEntry,
		GitStashEntry,
		GitTag,
		GitRemote,
		GitNestedRepoInfo,
		GitPullMode,
		GitPullResult,
		GitForcePullPreview,
		GitPruneCandidate,
		GitLockStatus
	} from '$shared/types/git';

	// Sub-components
	import CommitForm from '$frontend/components/git/CommitForm.svelte';
	import type { GitMoreAction } from '$frontend/components/git/GitMoreMenu.svelte';
	import ChangesSection from '$frontend/components/git/ChangesSection.svelte';
	import DiffViewer from '$frontend/components/git/DiffViewer.svelte';
	import GitLog from '$frontend/components/git/GitLog.svelte';
	import CommitFileList from '$frontend/components/git/CommitFileList.svelte';
	import ConflictResolver from '$frontend/components/git/ConflictResolver.svelte';
	import GitOperationBanner from '$frontend/components/git/GitOperationBanner.svelte';
	import GitReflogModal from '$frontend/components/git/GitReflogModal.svelte';
	import HostingView from '$frontend/components/git/hosting/HostingView.svelte';
	import HostingDetail from '$frontend/components/git/hosting/HostingDetail.svelte';
	import PublishRepoModal from '$frontend/components/git/hosting/PublishRepoModal.svelte';
	import RepoPickerModal from '$frontend/components/git/hosting/RepoPickerModal.svelte';
	import ForkOfferDialog from '$frontend/components/git/hosting/ForkOfferDialog.svelte';
	import PullRequestComposer from '$frontend/components/git/hosting/pulls/PullRequestComposer.svelte';
	import ProviderMark from '$frontend/components/common/display/ProviderMark.svelte';
	import { gitHostingStore, initGitHostingEvents } from '$frontend/stores/features/git-hosting.svelte';
	import { hostItemsStore } from '$frontend/stores/features/git-hosting-items.svelte';
	import { openHostConnect } from '$frontend/stores/ui/host-connect.svelte';

	// Derived state
	const hasActiveProject = $derived(projectState.currentProject !== null);
	const projectId = $derived(projectState.currentProject?.id || '');
	// File-watch events are keyed by workspace, so a worktree's changes never
	// reach a panel viewing the main tree.
	const watchScope = $derived(currentScopeKey() || projectId);

	// Git state
	let isRepo = $state(false);
	// Whether `git:status` has answered for the CURRENT project. `isRepo` alone
	// can't distinguish "not a repo" from "not asked yet", so the panel used to
	// flash "Not a git repository" on every switch — and, coming from a repo,
	// keep showing the previous project's repo UI until the answer arrived.
	let statusLoaded = $state(false);
	let isLoading = $state(false);
	let gitStatus = $state<GitStatus>({ staged: [], unstaged: [], untracked: [], conflicted: [] });
	let branchInfo = $state<GitBranchInfo | null>(null);

	// Action-bar busy flags are keyed per-project in the workspace store, so an
	// operation started for one project keeps its spinner (and clears the right
	// project's flag) even after the user switches projects mid-run.
	const ops = $derived(getGitOps(watchScope));
	const isCommitting = $derived(ops.isCommitting);

	// Repo is in a transitional state (detached HEAD or an in-progress operation
	// like rebase/merge/cherry-pick). Branch-targeted actions (push/pull/merge)
	// must be blocked while this is true — running them would operate on a detached
	// HEAD with no real branch name.
	const repoBusy = $derived(Boolean(branchInfo?.detached || branchInfo?.operation));
	const repoBusyReason = $derived(
		branchInfo?.operation
			? `A ${branchInfo.operation} is in progress — use Continue or Abort in the banner above.`
			: branchInfo?.detached
				? 'HEAD is detached (no branch checked out).'
				: ''
	);

	/**
	 * Guard for branch-targeted actions. Returns true (and surfaces a message) when
	 * the repo is mid-operation/detached, so callers should bail out.
	 */
	function blockedWhileBusy(action: string): boolean {
		if (!repoBusy) return false;
		showError(`Could not ${action}`, repoBusyReason);
		return true;
	}

	/**
	 * Why `flag` cannot start on a repo right now — its own operation or a
	 * conflicting one, from this tab or any other client — or null. Every
	 * action button renders this as its disabled state and tooltip.
	 */
	function busyReason(flag: keyof GitOpFlags, repoPath?: string): string | null {
		return getGitBusyReason(watchScope, flag, repoPath);
	}

	/**
	 * True while `flag` runs against `target`. An operation without a target
	 * (fetch all) counts for every row, since it covers all of them.
	 */
	function isOpOn(flag: keyof GitOpFlags, target: string, repoPath?: string): boolean {
		const op = getGitOpTarget(watchScope, flag, repoPath);
		return op !== null && (op.target === undefined || op.target === target);
	}

	/**
	 * Every git error in the panel is reported through here. A lock file left
	 * behind by a git process that died makes every later command fail with
	 * "index.lock: File exists" until someone deletes it by hand — so instead of
	 * repeating that verbatim, work out whether it is stale and offer to remove
	 * it when, and only when, that is safe.
	 */
	function showError(title: string, message?: string) {
		const lockPath = message?.match(/Unable to create '([^']+\.lock)'/)?.[1];
		if (!lockPath || !projectId) {
			notifyError(title, message);
			return;
		}
		void explainLock(title, message ?? '', lockPath);
	}

	async function explainLock(title: string, message: string, lockPath: string) {
		const pid = projectId;
		let status: GitLockStatus;
		try {
			status = await ws.http('git:lock-status', { projectId: pid, lockPath });
		} catch {
			notifyError(title, message);
			return;
		}
		if (!status.exists) {
			notifyError(title, 'Another git process held the repository lock and has since released it. Try again.');
			return;
		}
		if (!status.removable) {
			notifyError(
				title,
				status.clopenOpRunning
					? 'Another git operation is still running in this project. Try again when it finishes.'
					: 'Another git process — a terminal, an agent or your editor — is using this repository right now. Try again in a moment.'
			);
			return;
		}
		const seconds = Math.round(status.ageMs / 1000);
		const age = seconds >= 120 ? `${Math.round(seconds / 60)} minutes` : `${seconds} seconds`;
		requestConfirm({
			title: 'Repository Is Locked',
			message: `${title}: git found a lock file that has not changed for ${age}:\n${lockPath}\nNo git operation from Clopen is running. If no terminal, agent or editor is running git in this project either, the lock was left by a process that crashed and is safe to remove.`,
			type: 'warning',
			confirmText: 'Remove Lock',
			onConfirm: async () => {
				try {
					await ws.http('git:remove-stale-lock', { projectId: pid, lockPath });
					showSuccess('Lock removed', 'The repository is unlocked — run the action again.');
				} catch (err) {
					notifyError('Could not remove the lock', err instanceof Error ? err.message : undefined);
				}
			}
		});
	}

	// Remote state
	let remotes = $state<GitRemote[]>([]);
	let selectedRemote = $state('origin');

	function loadSelectedRemote(pid: string) {
		try {
			const saved = localStorage.getItem(`clopen:selectedRemote:${pid}`);
			if (saved) selectedRemote = saved;
		} catch { /* ignore */ }
	}

	function saveSelectedRemote() {
		if (!projectId) return;
		try {
			localStorage.setItem(`clopen:selectedRemote:${projectId}`, selectedRemote);
		} catch { /* ignore */ }
	}

	$effect(() => {
		if (!editingRemote) return;
		const handler = (e: KeyboardEvent) => {
			if (e.key === 'Escape' && !savingRemote) {
				editingRemote = null;
				editRemoteName = '';
				editRemoteUrl = '';
			}
		};
		document.addEventListener('keydown', handler);
		return () => document.removeEventListener('keydown', handler);
	});

	$effect(() => {
		if (projectId && selectedRemote) saveSelectedRemote();
	});
	let branchesLoadToken = 0;
	let isLoadingBranches = $state(false);
	let showAddRemoteForm = $state(false);
	let newRemoteName = $state('');
	let newRemoteUrl = $state('');
	let addingRemote = $state(false);
	let editingRemote = $state<string | null>(null);
	let editRemoteName = $state('');
	let editRemoteUrl = $state('');
	let savingRemote = $state(false);

	// Through `copyText`: Clopen is often opened over plain HTTP (a LAN or VPS
	// address), where `navigator.clipboard` does not exist and a copy would
	// silently do nothing.
	async function copyBranchName(name: string) {
		if (await copyText(name)) showCopied('Branch name');
		else showCopied('Branch name', false);
	}

	async function copyCommitHash(hash: string, e?: MouseEvent) {
		e?.stopPropagation();
		if (await copyText(hash)) showCopied('Commit hash');
		else showCopied('Commit hash', false);
	}

	/** Split a path into its file name and directory, like the History detail list. */
	function splitPath(path: string): { fileName: string; dirPath: string } {
		const parts = path.split(/[\\/]/);
		const fileName = parts.pop() || path;
		return { fileName, dirPath: parts.join('/') };
	}

	function formatShortPath(fullPath: string): string {
		if (!fullPath) return '';
		return fullPath
			.replace(/^\/Users\/[^/]+/, '~')
			.replace(/^\/home\/[^/]+/, '~');
	}

	async function handleDeleteRemoteBranch(remote: string, branch: string, repoPath?: string) {
		requestConfirm({
			title: 'Delete remote branch',
			message: `Delete branch "${branch}" from "${remote}"? This cannot be undone.`,
			type: 'error',
			confirmText: 'Delete',
			onConfirm: async () => {
				await runGitOp(watchScope, 'isBranching', async () => {
					try {
						await ws.http('git:delete-remote-branch', { projectId, remote, branch, repoPath });
						await loadBranches();
						showSuccess('Remote branch deleted', `Deleted ${remote}/${branch}.`);
					} catch (err) {
						debug.error('git', 'Failed to delete remote branch:', err);
						showError('Could not delete the branch', err instanceof Error ? err.message : undefined);
					}
				}, repoPath, `${remote}/${branch}`);
			}
		});
	}

	// View state
	let activeView = $state<'changes' | 'log' | 'branches' | 'more' | 'host'>('changes');

	// --- Hosting (GitHub, GitLab, …) ---
	let showPublishModal = $state(false);
	let showRepoPicker = $state(false);
	let prComposerOpen = $state(false);
	let forkOffer = $state<{ accountId: string; remote: string; repoName: string; login: string | null; hasUpstream: boolean } | null>(null);
	// Sub-tab for the "More" view (Tags / Stash / Contributors)
	let moreSubTab = $state<'tags' | 'stash' | 'contributors'>('tags');
	/** The ⋯ menu at the end of the view tabs — where Tags, Stash and Contributors live. */
	let showMoreViewMenu = $state(false);
	const MORE_VIEWS: { id: 'tags' | 'stash' | 'contributors'; label: string; icon: IconName }[] = [
		{ id: 'tags', label: 'Tags', icon: 'lucide:tag' },
		{ id: 'stash', label: 'Stash', icon: 'lucide:archive' },
		{ id: 'contributors', label: 'Contributors', icon: 'lucide:users' }
	];
	let viewMode = $state<'list' | 'diff'>('list');
	let showMergeBranchModal = $state(false);
	let mergeBranchName = $state('');
	let mergeMode = $state<'default' | 'no-ff' | 'squash'>('default');
	/**
	 * The branch picker is identical for merge and rebase, so one modal serves
	 * both; only the mode options and the final command differ.
	 */
	let mergeIntent = $state<'merge' | 'rebase'>('merge');
	let showConflictResolver = $state(false);
	let mergeRepoPath = $state<string | null>(null);
	const mergeableBranches = $derived.by(() => {
		if (mergeRepoPath) {
			const nested = branchInfo?.nested?.find(n => n.path === mergeRepoPath);
			return nested?.info.local.filter(branch => !branch.isCurrent) ?? [];
		}
		return branchInfo?.local.filter(branch => !branch.isCurrent) ?? [];
	});
	const mergeTargetBranch = $derived.by(() => {
		if (mergeRepoPath) {
			const nested = branchInfo?.nested?.find(n => n.path === mergeRepoPath);
			return nested?.info.current ?? 'current branch';
		}
		return branchInfo?.current ?? 'current branch';
	});

	// Local branch names that already exist on at least one remote
	// (matched by suffix `/{name}` on any remote branch). Used to decide
	// whether the push button should appear — the backend's `upstream`
	// field isn't reliably populated, so we cross-reference against the
	// remote branch list instead.
	const pushedBranchNames = $derived.by(() => {
		const set = new Set<string>();
		const remotes = branchInfo?.remote ?? [];
		for (const r of remotes) {
			const slash = r.name.indexOf('/');
			if (slash >= 0) {
				const localName = r.name.substring(slash + 1);
				set.add(localName);
			}
		}
		return set;
	});
	const selectedMergeBranch = $derived(
		mergeableBranches.find(branch => branch.name === mergeBranchName) ?? null
	);

	$effect(() => {
		if (!showMergeBranchModal) return;
		if (!mergeableBranches.some(branch => branch.name === mergeBranchName)) {
			mergeBranchName = mergeableBranches[0]?.name ?? '';
		}
	});

	// Git init state
	let isInitializing = $state(false);

	// Stash state
	interface StashEntryExtended extends GitStashEntry {
		repoPath?: string;
		repoRelPath?: string;
	}
	let stashEntries = $state<StashEntryExtended[]>([]);
	let isStashLoading = $state(false);
	let showStashSaveForm = $state(false);
	let stashMessage = $state('');
	// What a new stash takes: tracked changes, tracked plus untracked files, or
	// only what is staged. git cannot combine the last two.
	let stashScope = $state<'all' | 'untracked' | 'staged'>('all');
	let stashRepoPath = $state<string | undefined>(undefined);
	// Inline expanded stash entries → their file list (lazy-loaded), like the
	// per-commit file list under a branch.
	let expandedStashes = $state<Set<string>>(new Set());
	let stashFileState = $state<Record<string, { files: GitFileDiff[]; isLoading: boolean }>>({});

	// Tags state
	interface TagExtended extends GitTag {
		repoPath?: string;
		repoRelPath?: string;
	}
	let tags = $state<TagExtended[]>([]);
	let isTagsLoading = $state(false);
	let showCreateTagForm = $state(false);
	let newTagName = $state('');
	let newTagMessage = $state('');
	let tagRepoPath = $state<string | undefined>(undefined);

	// Inline create branch state
	let showCreateBranchForm = $state(false);
	let newBranchName = $state('');

	// Branches view state
	let branchesSearchQuery = $state('');
	let branchesSubTab = $state<'local' | 'remote'>('local');
	let branchSelectionMode = $state(false);
	let selectedBranchNames = $state<string[]>([]);
	let selectedRemoteBranches = $state<{ remote: string; branch: string }[]>([]);
	type BranchDeleteConfirmationItem = { name: string; upstream: string | null; deleteUpstream: boolean };
	let branchDeleteModalOpen = $state(false);
	let branchDeleteRepoPath = $state<string | undefined>(undefined);
	let branchDeleteItems = $state<BranchDeleteConfirmationItem[]>([]);

	// History view state — search & filter
	// `historySearchQuery` is what the input holds; `historySearchTerm` is the
	// debounced copy everything downstream reads, so a keystroke doesn't re-filter
	// and re-render the whole commit list.
	let historySearchQuery = $state('');
	let historySearchTerm = $state('');
	let historyAuthorFilter = $state<string>('all');
	let historyDateFrom = $state('');
	let historyDateTo = $state('');
	let historyBranchFilter = $state<string>('current');
	let showHistoryFilterMenu = $state(false);

	$effect(() => {
		const q = historySearchQuery;
		if (q === historySearchTerm) return;
		const t = setTimeout(() => (historySearchTerm = q), 200);
		return () => clearTimeout(t);
	});

	// Per-nested-repo branches view state
	let nestedSearchQueries = $state<Record<string, string>>({});
	let nestedRemoteSearchQueries = $state<Record<string, string>>({});
	let nestedShowCreateForm = $state<Record<string, boolean>>({});
	let nestedNewBranchNames = $state<Record<string, string>>({});
	let nestedBranchDrafts = $state<Record<string, string>>({});
	let nestedShowBranchDrafts = $state<Record<string, boolean>>({});
	let nestedBranchesSubTabs = $state<Record<string, 'local' | 'remote'>>({});
	let nestedBranchSelectionModes = $state<Record<string, boolean>>({});
	let nestedSelectedBranchNames = $state<Record<string, string[]>>({});
	let nestedSelectedRemoteBranches = $state<Record<string, { remote: string; branch: string }[]>>({});
	let nestedSelectAllBranchElements = $state<Record<string, HTMLInputElement | undefined>>({});
	let nestedReposHeight = $state(300);
	let nestedReposHeights = $state<Record<string, number>>({});
	let isNestedRepoResizing = $state<Record<string, boolean>>({});
	let mainBranchesHeight = $state<number | undefined>(undefined);
	let mainChangesHeight = $state<number | undefined>(undefined);
	let mainLogHeight = $state<number | undefined>(undefined);
	let mainStashHeight = $state<number | undefined>(undefined);
	let mainTagsHeight = $state<number | undefined>(undefined);
	let mainContributorsHeight = $state<number | undefined>(undefined);
	let nestedReposCollapsed = $state<Record<string, boolean>>({});
	let nestedShowAddRemoteForm = $state<Record<string, boolean>>({});
	let nestedNewRemoteNames = $state<Record<string, string>>({});
	let nestedNewRemoteUrls = $state<Record<string, string>>({});
	let nestedAddingRemote = $state<Record<string, boolean>>({});
	let nestedEditingRemote = $state<Record<string, string | null>>({});
	let nestedEditRemoteNames = $state<Record<string, string>>({});
	let nestedEditRemoteUrls = $state<Record<string, string>>({});
	let nestedSavingRemote = $state<Record<string, boolean>>({});
	let nestedActiveRemotes = $state<Record<string, string>>({});
	let nestedRemotesList = $state<Record<string, GitRemote[]>>({});
	const MIN_NESTED_REPO_HEIGHT = 250;
	const MAX_NESTED_REPO_HEIGHT = 500;

	// When all nested subrepos are collapsed, reset the main heights so the main
	// content area grows back to fill the panel (no dead space left behind).
	$effect(() => {
		const nested = branchInfo?.nested;
		if (!nested || nested.length === 0) return;
		const allCollapsed = nested.every(n => nestedReposCollapsed[n.relPath] !== undefined
			? nestedReposCollapsed[n.relPath]
			: true);
		if (allCollapsed) {
			mainChangesHeight = undefined;
			mainBranchesHeight = undefined;
			mainLogHeight = undefined;
			mainStashHeight = undefined;
			mainTagsHeight = undefined;
			mainContributorsHeight = undefined;
		}
	});

	function toggleNestedRepoCollapsed(relPath: string) {
		if (!branchInfo?.nested) return;

		const repoIndex = branchInfo.nested.findIndex(r => r.relPath === relPath);
		const defaultCollapsed = true;
		const currentCollapsed = nestedReposCollapsed[relPath] !== undefined
			? nestedReposCollapsed[relPath]
			: defaultCollapsed;

		const isExpanding = currentCollapsed;

		if (isExpanding) {
			// Accordion: collapse every other nested repo so only one stays open at a time.
			const nextCollapsedState: Record<string, boolean> = {};
			for (const repo of branchInfo.nested) {
				nextCollapsedState[repo.relPath] = repo.relPath !== relPath;
			}
			nestedReposCollapsed = { ...nestedReposCollapsed, ...nextCollapsedState };

			if (activeView === 'log') {
				const nested = branchInfo.nested.find(r => r.relPath === relPath);
				if (nested && (!nestedCommits[relPath] || nestedCommits[relPath].length === 0)) {
					loadNestedLog(relPath, nested.path, true);
				}
			}
		} else {
			nestedReposCollapsed = {
				...nestedReposCollapsed,
				[relPath]: true
			};
		}
	}

	function startNestedRepoResize(e: MouseEvent, relPath: string) {
		e.preventDefault();
		e.stopPropagation();
		isNestedRepoResizing = { ...isNestedRepoResizing, [relPath]: true };
		const startY = e.clientY;
		const subrepoEl = (e.currentTarget as HTMLElement).parentElement;
		const startHeight = nestedReposHeights[relPath] ?? (subrepoEl?.offsetHeight ?? 260);
		const mainListEl = subrepoEl?.previousElementSibling as HTMLElement | null;
		const hasMainList = mainListEl && mainListEl.classList.contains('overflow-y-auto');
		const startMainHeight = hasMainList ? mainListEl.offsetHeight : 0;

		function onMove(ev: MouseEvent) {
			const delta = ev.clientY - startY;

			// Enforce at least 3 main repo branches are visible (approx 120px minimum height)
			let maxAllowedSubHeight = MAX_NESTED_REPO_HEIGHT;
			if (hasMainList && mainListEl) {
				maxAllowedSubHeight = Math.min(MAX_NESTED_REPO_HEIGHT, startHeight + startMainHeight - 120);
			}

			const newSubHeight = Math.min(
				maxAllowedSubHeight,
				Math.max(MIN_NESTED_REPO_HEIGHT, startHeight - delta)
			);

			if (hasMainList && mainListEl) {
				const actualDelta = newSubHeight - startHeight;
				mainBranchesHeight = startMainHeight - actualDelta;
			}
			nestedReposHeights = { ...nestedReposHeights, [relPath]: newSubHeight };
		}
		function onUp() {
			isNestedRepoResizing = { ...isNestedRepoResizing, [relPath]: false };
			window.removeEventListener('mousemove', onMove);
			window.removeEventListener('mouseup', onUp);
			markGitUiDirty();
		}
		window.addEventListener('mousemove', onMove);
		window.addEventListener('mouseup', onUp);
	}

	function startNestedChangesResize(e: MouseEvent, relPath: string) {
		e.preventDefault();
		e.stopPropagation();
		isNestedRepoResizing = { ...isNestedRepoResizing, [relPath]: true };
		const startY = e.clientY;
		const subrepoEl = (e.currentTarget as HTMLElement).parentElement;
		const startHeight = nestedReposHeights[relPath] ?? (subrepoEl?.offsetHeight ?? 260);
		const mainListEl = subrepoEl?.previousElementSibling as HTMLElement | null;
		const hasMainList = mainListEl && mainListEl.classList.contains('overflow-y-auto');
		const startMainHeight = hasMainList ? mainListEl.offsetHeight : 0;

		function onMove(ev: MouseEvent) {
			const delta = ev.clientY - startY;
			let maxAllowedSubHeight = MAX_NESTED_REPO_HEIGHT;
			if (hasMainList && mainListEl) {
				maxAllowedSubHeight = Math.min(MAX_NESTED_REPO_HEIGHT, startHeight + startMainHeight - 80);
			}
			const newSubHeight = Math.min(
				maxAllowedSubHeight,
				Math.max(MIN_NESTED_REPO_HEIGHT, startHeight - delta)
			);
			if (hasMainList && mainListEl) {
				const actualDelta = newSubHeight - startHeight;
				mainChangesHeight = startMainHeight - actualDelta;
			}
			nestedReposHeights = { ...nestedReposHeights, [relPath]: newSubHeight };
		}
		function onUp() {
			isNestedRepoResizing = { ...isNestedRepoResizing, [relPath]: false };
			window.removeEventListener('mousemove', onMove);
			window.removeEventListener('mouseup', onUp);
			markGitUiDirty();
		}
		window.addEventListener('mousemove', onMove);
		window.addEventListener('mouseup', onUp);
	}

	function startNestedLogResize(e: MouseEvent, relPath: string) {
		e.preventDefault();
		e.stopPropagation();
		isNestedRepoResizing = { ...isNestedRepoResizing, [relPath]: true };
		const startY = e.clientY;
		const subrepoEl = (e.currentTarget as HTMLElement).parentElement;
		const startHeight = nestedReposHeights[relPath] ?? (subrepoEl?.offsetHeight ?? 260);
		const mainListEl = subrepoEl?.previousElementSibling as HTMLElement | null;
		const hasMainList = mainListEl && (mainListEl.classList.contains('overflow-y-auto') || mainListEl.querySelector('.overflow-y-auto'));
		const actualMainListEl = mainListEl && mainListEl.classList.contains('overflow-y-auto')
			? mainListEl
			: (mainListEl?.querySelector('.overflow-y-auto') as HTMLElement | null);
		const startMainHeight = actualMainListEl ? actualMainListEl.offsetHeight : 0;

		function onMove(ev: MouseEvent) {
			const delta = ev.clientY - startY;

			let maxAllowedSubHeight = MAX_NESTED_REPO_HEIGHT;
			if (actualMainListEl) {
				maxAllowedSubHeight = Math.min(MAX_NESTED_REPO_HEIGHT, startHeight + startMainHeight - 144);
			}

			const newSubHeight = Math.min(
				maxAllowedSubHeight,
				Math.max(MIN_NESTED_REPO_HEIGHT, startHeight - delta)
			);

			if (actualMainListEl) {
				const actualDelta = newSubHeight - startHeight;
				mainLogHeight = startMainHeight - actualDelta;
			}
			nestedReposHeights = { ...nestedReposHeights, [relPath]: newSubHeight };
		}
		function onUp() {
			isNestedRepoResizing = { ...isNestedRepoResizing, [relPath]: false };
			window.removeEventListener('mousemove', onMove);
			window.removeEventListener('mouseup', onUp);
			markGitUiDirty();
		}
		window.addEventListener('mousemove', onMove);
		window.addEventListener('mouseup', onUp);
	}

	function startNestedStashResize(e: MouseEvent, relPath: string) {
		e.preventDefault();
		e.stopPropagation();
		isNestedRepoResizing = { ...isNestedRepoResizing, [relPath]: true };
		const startY = e.clientY;
		const subrepoEl = (e.currentTarget as HTMLElement).parentElement;
		const startHeight = nestedReposHeights[relPath] ?? (subrepoEl?.offsetHeight ?? 260);
		const mainListEl = subrepoEl?.previousElementSibling as HTMLElement | null;
		const hasMainList = mainListEl && (mainListEl.classList.contains('overflow-y-auto') || mainListEl.querySelector('.overflow-y-auto'));
		const actualMainListEl = mainListEl && mainListEl.classList.contains('overflow-y-auto')
			? mainListEl
			: (mainListEl?.querySelector('.overflow-y-auto') as HTMLElement | null);
		const startMainHeight = actualMainListEl ? actualMainListEl.offsetHeight : 0;

		function onMove(ev: MouseEvent) {
			const delta = ev.clientY - startY;

			let maxAllowedSubHeight = MAX_NESTED_REPO_HEIGHT;
			if (actualMainListEl) {
				maxAllowedSubHeight = Math.min(MAX_NESTED_REPO_HEIGHT, startHeight + startMainHeight - 120);
			}

			const newSubHeight = Math.min(
				maxAllowedSubHeight,
				Math.max(MIN_NESTED_REPO_HEIGHT, startHeight - delta)
			);

			if (actualMainListEl) {
				const actualDelta = newSubHeight - startHeight;
				mainStashHeight = startMainHeight - actualDelta;
			}
			nestedReposHeights = { ...nestedReposHeights, [relPath]: newSubHeight };
		}
		function onUp() {
			isNestedRepoResizing = { ...isNestedRepoResizing, [relPath]: false };
			window.removeEventListener('mousemove', onMove);
			window.removeEventListener('mouseup', onUp);
			markGitUiDirty();
		}
		window.addEventListener('mousemove', onMove);
		window.addEventListener('mouseup', onUp);
	}

	function startNestedTagsResize(e: MouseEvent, relPath: string) {
		e.preventDefault();
		e.stopPropagation();
		isNestedRepoResizing = { ...isNestedRepoResizing, [relPath]: true };
		const startY = e.clientY;
		const subrepoEl = (e.currentTarget as HTMLElement).parentElement;
		const startHeight = nestedReposHeights[relPath] ?? (subrepoEl?.offsetHeight ?? 260);
		const mainListEl = subrepoEl?.previousElementSibling as HTMLElement | null;
		const hasMainList = mainListEl && (mainListEl.classList.contains('overflow-y-auto') || mainListEl.querySelector('.overflow-y-auto'));
		const actualMainListEl = mainListEl && mainListEl.classList.contains('overflow-y-auto')
			? mainListEl
			: (mainListEl?.querySelector('.overflow-y-auto') as HTMLElement | null);
		const startMainHeight = actualMainListEl ? actualMainListEl.offsetHeight : 0;

		function onMove(ev: MouseEvent) {
			const delta = ev.clientY - startY;

			let maxAllowedSubHeight = MAX_NESTED_REPO_HEIGHT;
			if (actualMainListEl) {
				maxAllowedSubHeight = Math.min(MAX_NESTED_REPO_HEIGHT, startHeight + startMainHeight - 120);
			}

			const newSubHeight = Math.min(
				maxAllowedSubHeight,
				Math.max(MIN_NESTED_REPO_HEIGHT, startHeight - delta)
			);

			if (actualMainListEl) {
				const actualDelta = newSubHeight - startHeight;
				mainTagsHeight = startMainHeight - actualDelta;
			}
			nestedReposHeights = { ...nestedReposHeights, [relPath]: newSubHeight };
		}
		function onUp() {
			isNestedRepoResizing = { ...isNestedRepoResizing, [relPath]: false };
			window.removeEventListener('mousemove', onMove);
			window.removeEventListener('mouseup', onUp);
			markGitUiDirty();
		}
		window.addEventListener('mousemove', onMove);
		window.addEventListener('mouseup', onUp);
	}

	function startNestedContributorsResize(e: MouseEvent, relPath: string) {
		e.preventDefault();
		e.stopPropagation();
		isNestedRepoResizing = { ...isNestedRepoResizing, [relPath]: true };
		const startY = e.clientY;
		const subrepoEl = (e.currentTarget as HTMLElement).parentElement;
		const startHeight = nestedReposHeights[relPath] ?? (subrepoEl?.offsetHeight ?? 260);
		const mainListEl = subrepoEl?.previousElementSibling as HTMLElement | null;
		const hasMainList = mainListEl && (mainListEl.classList.contains('overflow-y-auto') || mainListEl.querySelector('.overflow-y-auto'));
		const actualMainListEl = mainListEl && mainListEl.classList.contains('overflow-y-auto')
			? mainListEl
			: (mainListEl?.querySelector('.overflow-y-auto') as HTMLElement | null);
		const startMainHeight = actualMainListEl ? actualMainListEl.offsetHeight : 0;

		function onMove(ev: MouseEvent) {
			const delta = ev.clientY - startY;

			let maxAllowedSubHeight = MAX_NESTED_REPO_HEIGHT;
			if (actualMainListEl) {
				maxAllowedSubHeight = Math.min(MAX_NESTED_REPO_HEIGHT, startHeight + startMainHeight - 120);
			}

			const newSubHeight = Math.min(
				maxAllowedSubHeight,
				Math.max(MIN_NESTED_REPO_HEIGHT, startHeight - delta)
			);

			if (actualMainListEl) {
				const actualDelta = newSubHeight - startHeight;
				mainContributorsHeight = startMainHeight - actualDelta;
			}
			nestedReposHeights = { ...nestedReposHeights, [relPath]: newSubHeight };
		}
		function onUp() {
			isNestedRepoResizing = { ...isNestedRepoResizing, [relPath]: false };
			window.removeEventListener('mousemove', onMove);
			window.removeEventListener('mouseup', onUp);
			markGitUiDirty();
		}
		window.addEventListener('mousemove', onMove);
		window.addEventListener('mouseup', onUp);
	}

	function nestedSearchQuery(relPath: string): string {
		return nestedSearchQueries[relPath] ?? '';
	}
	function setNestedSearchQuery(relPath: string, value: string) {
		nestedSearchQueries = { ...nestedSearchQueries, [relPath]: value };
	}
	function nestedRemoteSearchQuery(relPath: string): string {
		return nestedRemoteSearchQueries[relPath] ?? '';
	}
	function setNestedRemoteSearchQuery(relPath: string, value: string) {
		nestedRemoteSearchQueries = { ...nestedRemoteSearchQueries, [relPath]: value };
	}
	/** Switch Local/Remote for the whole view; a sub-repo can still be switched on its own. */
	function setBranchesSubTab(value: 'local' | 'remote') {
		cancelBranchSelection();
		branchesSubTab = value;
		branchesSearchQuery = '';
		nestedBranchesSubTabs = {};
		nestedBranchSelectionModes = {};
		nestedSelectedBranchNames = {};
		nestedSelectedRemoteBranches = {};
		if (value === 'local') {
			showCreateBranchForm = false;
			newBranchName = '';
		}
	}
	function startBranchSelection() {
		branchSelectionMode = true;
		selectedBranchNames = [];
		selectedRemoteBranches = [];
	}
	function cancelBranchSelection() {
		branchSelectionMode = false;
		selectedBranchNames = [];
		selectedRemoteBranches = [];
	}
	function toggleSelectedBranch(name: string) {
		selectedBranchNames = selectedBranchNames.includes(name)
			? selectedBranchNames.filter(branchName => branchName !== name)
			: [...selectedBranchNames, name];
	}
	function toggleSelectedRemoteBranch(remote: string, branch: string) {
		const isSelected = selectedRemoteBranches.some(target => target.remote === remote && target.branch === branch);
		selectedRemoteBranches = isSelected
			? selectedRemoteBranches.filter(target => target.remote !== remote || target.branch !== branch)
			: [...selectedRemoteBranches, { remote, branch }];
	}
	function remoteBranchSelectionTarget(name: string): { remote: string; branch: string } | null {
		const remote = remotes.reduce<GitRemote | null>((match, candidate) => {
			if (!name.startsWith(`${candidate.name}/`)) return match;
			return !match || candidate.name.length > match.name.length ? candidate : match;
		}, null);
		return remote ? { remote: remote.name, branch: name.slice(remote.name.length + 1) } : null;
	}
	function nestedBranchesSubTab(relPath: string): 'local' | 'remote' {
		return nestedBranchesSubTabs[relPath] ?? branchesSubTab;
	}
	function nestedBranchSelectionMode(relPath: string): boolean {
		return nestedBranchSelectionModes[relPath] ?? false;
	}
	function nestedSelectedLocalBranches(relPath: string): string[] {
		return nestedSelectedBranchNames[relPath] ?? [];
	}
	function nestedSelectedRemoteBranchTargets(relPath: string): { remote: string; branch: string }[] {
		return nestedSelectedRemoteBranches[relPath] ?? [];
	}
	function startNestedBranchSelection(relPath: string) {
		nestedBranchSelectionModes = { ...nestedBranchSelectionModes, [relPath]: true };
		nestedSelectedBranchNames = { ...nestedSelectedBranchNames, [relPath]: [] };
		nestedSelectedRemoteBranches = { ...nestedSelectedRemoteBranches, [relPath]: [] };
	}
	function cancelNestedBranchSelection(relPath: string) {
		nestedBranchSelectionModes = { ...nestedBranchSelectionModes, [relPath]: false };
		nestedSelectedBranchNames = { ...nestedSelectedBranchNames, [relPath]: [] };
		nestedSelectedRemoteBranches = { ...nestedSelectedRemoteBranches, [relPath]: [] };
	}
	function toggleNestedSelectedBranch(relPath: string, name: string) {
		const selected = nestedSelectedLocalBranches(relPath);
		nestedSelectedBranchNames = {
			...nestedSelectedBranchNames,
			[relPath]: selected.includes(name) ? selected.filter(branchName => branchName !== name) : [...selected, name]
		};
	}
	function toggleNestedSelectedRemoteBranch(relPath: string, remote: string, branch: string) {
		const selected = nestedSelectedRemoteBranchTargets(relPath);
		const isSelected = selected.some(target => target.remote === remote && target.branch === branch);
		nestedSelectedRemoteBranches = {
			...nestedSelectedRemoteBranches,
			[relPath]: isSelected
				? selected.filter(target => target.remote !== remote || target.branch !== branch)
				: [...selected, { remote, branch }]
		};
	}
	function setNestedBranchesSubTab(relPath: string, value: 'local' | 'remote') {
		cancelNestedBranchSelection(relPath);
		nestedBranchesSubTabs = { ...nestedBranchesSubTabs, [relPath]: value };
		nestedSearchQueries = { ...nestedSearchQueries, [relPath]: '' };
		nestedRemoteSearchQueries = { ...nestedRemoteSearchQueries, [relPath]: '' };
	}
	// A sub-repo's remotes are read when its Remote tab first comes on screen,
	// whichever way it got there: its own tab, the shared one, or being expanded.
	$effect(() => {
		if (activeView !== 'branches') return;
		for (const nested of branchInfo?.nested ?? []) {
			const isOpen = nestedReposCollapsed[nested.relPath] === false;
			if (!isOpen || nestedBranchesSubTab(nested.relPath) !== 'remote' || nestedRemotesList[nested.relPath]) continue;
			untrack(() => void loadNestedRemotes(nested));
		}
	});
	function toggleNestedCreateForm(relPath: string) {
		nestedShowCreateForm = { ...nestedShowCreateForm, [relPath]: !nestedShowCreateForm[relPath] };
		if (!nestedShowCreateForm[relPath]) {
			nestedNewBranchNames = { ...nestedNewBranchNames, [relPath]: '' };
		}
	}
	function nestedNewBranchName(relPath: string): string {
		return nestedNewBranchNames[relPath] ?? '';
	}
	function setNestedNewBranchName(relPath: string, value: string) {
		nestedNewBranchNames = { ...nestedNewBranchNames, [relPath]: value };
	}

	const filteredLocalBranches = $derived(
		branchInfo?.local.filter(b =>
			branchesSubTab !== 'local' || !branchesSearchQuery || b.name.toLowerCase().includes(branchesSearchQuery.toLowerCase())
		) ?? []
	);

	const filteredRemoteBranches = $derived(
		branchInfo?.remote.filter(b =>
			branchesSubTab !== 'remote' || !branchesSearchQuery || b.name.toLowerCase().includes(branchesSearchQuery.toLowerCase())
		) ?? []
	);
	const visibleLocalBranchNames = $derived(filteredLocalBranches.filter(branch => !branch.isCurrent).map(branch => branch.name));
	const visibleRemoteBranchTargets = $derived(
		filteredRemoteBranches.flatMap(branch => {
			const target = remoteBranchSelectionTarget(branch.name);
			return target ? [target] : [];
		})
	);
	const visibleRemoteBranchKeys = $derived(new Set(visibleRemoteBranchTargets.map(target => `${target.remote}\0${target.branch}`)));
	const selectedLocalBranchNames = $derived(new Set(selectedBranchNames));
	const visibleBranchSelectionTotal = $derived(
		branchesSubTab === 'local' ? visibleLocalBranchNames.length : visibleRemoteBranchTargets.length
	);
	const visibleBranchSelectionCount = $derived(
		branchesSubTab === 'local'
			? visibleLocalBranchNames.filter(name => selectedLocalBranchNames.has(name)).length
			: selectedRemoteBranches.filter(target => visibleRemoteBranchKeys.has(`${target.remote}\0${target.branch}`)).length
	);
	const allVisibleBranchesSelected = $derived(
		visibleBranchSelectionTotal > 0 && visibleBranchSelectionCount === visibleBranchSelectionTotal
	);
	let selectAllBranchesEl = $state<HTMLInputElement | undefined>();
	$effect(() => {
		if (selectAllBranchesEl) {
			selectAllBranchesEl.indeterminate = visibleBranchSelectionCount > 0 && !allVisibleBranchesSelected;
		}
	});
	$effect(() => {
		if (!branchSelectionMode) return;
		if (branchesSubTab === 'local') {
			const visible = new Set(visibleLocalBranchNames);
			const retained = selectedBranchNames.filter(name => visible.has(name));
			if (retained.length !== selectedBranchNames.length) selectedBranchNames = retained;
			return;
		}
		const retained = selectedRemoteBranches.filter(target => visibleRemoteBranchKeys.has(`${target.remote}\0${target.branch}`));
		if (retained.length !== selectedRemoteBranches.length) selectedRemoteBranches = retained;
	});
	function toggleAllVisibleBranches() {
		if (branchesSubTab === 'local') {
			selectedBranchNames = allVisibleBranchesSelected ? [] : [...visibleLocalBranchNames];
			return;
		}
		selectedRemoteBranches = allVisibleBranchesSelected ? [] : [...visibleRemoteBranchTargets];
	}

	function filteredNestedLocalBranches(nested: GitNestedRepoInfo): GitBranch[] {
		const q = nestedSearchQuery(nested.relPath);
		return nested.info.local.filter(b => !q || b.name.toLowerCase().includes(q.toLowerCase()));
	}
	function filteredNestedRemoteBranches(nested: GitNestedRepoInfo): GitBranch[] {
		const q = nestedRemoteSearchQuery(nested.relPath);
		return nested.info.remote.filter(b => !q || b.name.toLowerCase().includes(q.toLowerCase()));
	}
	function nestedRemoteBranchSelectionTargets(nested: GitNestedRepoInfo): { remote: string; branch: string }[] {
		const remotes = nestedRemotesList[nested.relPath] ?? [];
		return filteredNestedRemoteBranches(nested).flatMap(branch => {
			const remote = remotes.reduce<GitRemote | null>((match, candidate) => {
				if (!branch.name.startsWith(`${candidate.name}/`)) return match;
				return !match || candidate.name.length > match.name.length ? candidate : match;
			}, null);
			return remote ? [{ remote: remote.name, branch: branch.name.slice(remote.name.length + 1) }] : [];
		});
	}
	function nestedBranchSelectionSummary(nested: GitNestedRepoInfo) {
		const relPath = nested.relPath;
		const localBranchNames = filteredNestedLocalBranches(nested).filter(branch => !branch.isCurrent).map(branch => branch.name);
		const remoteBranchTargets = nestedRemoteBranchSelectionTargets(nested);
		const selectedLocalNames = new Set(nestedSelectedLocalBranches(relPath));
		const visibleRemoteKeys = new Set(remoteBranchTargets.map(target => `${target.remote}\0${target.branch}`));
		const isLocal = nestedBranchesSubTab(relPath) === 'local';
		const total = isLocal ? localBranchNames.length : remoteBranchTargets.length;
		const count = isLocal
			? localBranchNames.filter(name => selectedLocalNames.has(name)).length
			: nestedSelectedRemoteBranchTargets(relPath).filter(target => visibleRemoteKeys.has(`${target.remote}\0${target.branch}`)).length;
		return {
			total,
			count,
			allSelected: total > 0 && count === total,
			localBranchNames,
			remoteBranchTargets
		};
	}
	function toggleAllVisibleNestedBranches(nested: GitNestedRepoInfo) {
		const summary = nestedBranchSelectionSummary(nested);
		if (nestedBranchesSubTab(nested.relPath) === 'local') {
			nestedSelectedBranchNames = {
				...nestedSelectedBranchNames,
				[nested.relPath]: summary.allSelected ? [] : summary.localBranchNames
			};
			return;
		}
		nestedSelectedRemoteBranches = {
			...nestedSelectedRemoteBranches,
			[nested.relPath]: summary.allSelected ? [] : summary.remoteBranchTargets
		};
	}
	$effect(() => {
		for (const nested of branchInfo?.nested ?? []) {
			const relPath = nested.relPath;
			const checkbox = nestedSelectAllBranchElements[relPath];
			const summary = nestedBranchSelectionSummary(nested);
			if (checkbox) checkbox.indeterminate = summary.count > 0 && !summary.allSelected;
			if (!nestedBranchSelectionMode(relPath)) continue;

			if (nestedBranchesSubTab(relPath) === 'local') {
				const visible = new Set(summary.localBranchNames);
				const selected = nestedSelectedLocalBranches(relPath);
				const retained = selected.filter(name => visible.has(name));
				if (retained.length !== selected.length) {
					nestedSelectedBranchNames = { ...nestedSelectedBranchNames, [relPath]: retained };
				}
				continue;
			}
			const visible = new Set(summary.remoteBranchTargets.map(target => `${target.remote}\0${target.branch}`));
			const selected = nestedSelectedRemoteBranchTargets(relPath);
			const retained = selected.filter(target => visible.has(`${target.remote}\0${target.branch}`));
			if (retained.length !== selected.length) {
				nestedSelectedRemoteBranches = { ...nestedSelectedRemoteBranches, [relPath]: retained };
			}
		}
	});
	function nestedRemoteNames(nested: GitNestedRepoInfo): string[] {
		const names = new Set<string>();
		for (const b of nested.info.remote) {
			const slash = b.name.indexOf('/');
			if (slash < 0) continue;
			names.add(b.name.substring(0, slash));
		}
		return [...names];
	}
	function getNestedSelectedRemote(nested: GitNestedRepoInfo): string {
		const subRemotes = nestedRemoteNames(nested);
		if (subRemotes.length === 0) return 'origin';
		const active = nestedActiveRemotes[nested.relPath];
		if (active && subRemotes.includes(active)) return active;
		if (subRemotes.includes(selectedRemote)) return selectedRemote;
		return subRemotes[0];
	}
	function pushedBranchNamesFromInfo(info: GitBranchInfo): Set<string> {
		const set = new Set<string>();
		for (const r of info.remote) {
			const slash = r.name.indexOf('/');
			if (slash >= 0) set.add(r.name.substring(slash + 1));
		}
		return set;
	}
	function nestedPushedBranchNames(nested: GitNestedRepoInfo): Set<string> {
		return pushedBranchNamesFromInfo(nested.info);
	}
	async function handleCreateNestedBranch(nested: GitNestedRepoInfo) {
		if (!projectId) return;
		const name = nestedNewBranchName(nested.relPath).trim();
		if (!name) return;
		await runGitOp(watchScope, 'isBranching', async () => {
		try {
			await ws.http('git:create-branch', { projectId, name, repoPath: nested.path });
			showSuccess('Branch created', `Created "${name}" in ${nested.relPath}.`);
			nestedNewBranchNames = { ...nestedNewBranchNames, [nested.relPath]: '' };
			nestedShowCreateForm = { ...nestedShowCreateForm, [nested.relPath]: false };
			await loadBranches();
		} catch (err) {
			debug.error('git', 'Failed to create nested branch:', err);
			showError('Could not create the branch', err instanceof Error ? err.message : undefined);
		}
		}, nested.path);
	}
	async function handleSwitchNestedBranch(nested: GitNestedRepoInfo, name: string) {
		await runGitOp(watchScope, 'isBranching', async () => {
		try {
			await ws.http('git:switch-branch', { projectId, name, repoPath: nested.path });
			showSuccess('Branch switched', `Switched to "${name}" in ${nested.relPath}.`);
			await loadBranches();
		} catch (err) {
			debug.error('git', 'Failed to switch nested branch:', err);
			showError('Could not switch branch', err instanceof Error ? err.message : undefined);
		}
		}, nested.path);
	}
	function handleDeleteNestedBranch(nested: GitNestedRepoInfo, name: string) {
		requestConfirm({
			title: 'Delete Branch',
			message: `Delete branch "${name}" in ${nested.relPath}?`,
			type: 'error',
			confirmText: 'Delete',
			onConfirm: async () => {
				await runGitOp(watchScope, 'isBranching', async () => {
					try {
						await ws.http('git:delete-branch', { projectId, name, repoPath: nested.path });
						await loadBranches();
					} catch (err) {
						debug.error('git', 'Failed to delete nested branch:', err);
						requestConfirm({
							title: 'Force Delete Branch',
							message: 'Branch is not fully merged. Force delete?',
							type: 'error',
							confirmText: 'Force Delete',
							// Its own guard: answered after the first attempt released.
							onConfirm: async () => {
								await runGitOp(watchScope, 'isBranching', async () => {
									try {
										await ws.http('git:delete-branch', { projectId, name, force: true, repoPath: nested.path });
										await loadBranches();
									} catch (forceErr) {
										showError('Could not delete the branch', forceErr instanceof Error ? forceErr.message : undefined);
									}
								}, nested.path);
							}
						});
					}
				}, nested.path);
			}
		});
	}

	function setNestedActiveRemote(name: string, relPath: string) {
		nestedActiveRemotes = { ...nestedActiveRemotes, [relPath]: name };
	}

	async function handleNestedAddRemote(relPath: string) {
		if (!projectId) return;
		const name = (nestedNewRemoteNames[relPath] ?? '').trim();
		const url = (nestedNewRemoteUrls[relPath] ?? '').trim();
		if (!name || !url) return;
		const nestedPath = branchInfo?.nested?.find(entry => entry.relPath === relPath)?.path;
		await runGitOp(watchScope, 'isConfiguring', async () => {
		nestedAddingRemote = { ...nestedAddingRemote, [relPath]: true };
		try {
			const nested = branchInfo?.nested?.find(n => n.relPath === relPath);
			await ws.http('git:add-remote', { projectId, name, url, repoPath: nested?.path });
			showSuccess('Remote added', `${name} → ${url}`);
			nestedNewRemoteNames = { ...nestedNewRemoteNames, [relPath]: '' };
			nestedNewRemoteUrls = { ...nestedNewRemoteUrls, [relPath]: '' };
			nestedShowAddRemoteForm = { ...nestedShowAddRemoteForm, [relPath]: false };
			await loadBranches();
			if (nested) await loadNestedRemotes(nested);
		} catch (err) {
			debug.error('git', 'Failed to add remote:', err);
			showError('Could not add the remote', (err as Error).message);
		} finally {
			nestedAddingRemote = { ...nestedAddingRemote, [relPath]: false };
		}
		}, nestedPath);
	}

	async function handleNestedSaveRemote(relPath: string) {
		if (!projectId) return;
		const oldName = nestedEditingRemote[relPath] ?? '';
		const newName = (nestedEditRemoteNames[relPath] ?? '').trim();
		const newUrl = (nestedEditRemoteUrls[relPath] ?? '').trim();
		if (!oldName || !newName || !newUrl) return;
		const nestedPath = branchInfo?.nested?.find(entry => entry.relPath === relPath)?.path;
		await runGitOp(watchScope, 'isConfiguring', async () => {
		nestedSavingRemote = { ...nestedSavingRemote, [relPath]: true };
		try {
			const nested = branchInfo?.nested?.find(n => n.relPath === relPath);
			await ws.http('git:edit-remote', { projectId, oldName, newName, newUrl, repoPath: nested?.path });
			showSuccess('Remote updated', `${oldName} → ${newName}`);
			nestedEditingRemote = { ...nestedEditingRemote, [relPath]: null };
			nestedEditRemoteNames = { ...nestedEditRemoteNames, [relPath]: '' };
			nestedEditRemoteUrls = { ...nestedEditRemoteUrls, [relPath]: '' };
			await Promise.all([loadBranches(), nested ? loadNestedRemotes(nested) : Promise.resolve()]);
		} catch (err) {
			debug.error('git', 'Failed to update remote:', err);
			showError('Could not update the remote', (err as Error).message);
		} finally {
			nestedSavingRemote = { ...nestedSavingRemote, [relPath]: false };
		}
		}, nestedPath);
	}

	async function handleNestedRemoveRemote(name: string, relPath: string) {
		requestConfirm({
			title: 'Remove Remote',
			message: `Disconnect remote "${name}"? This will not delete the remote repository itself.`,
			type: 'warning',
			confirmText: 'Remove',
			onConfirm: async () => {
				const nested = branchInfo?.nested?.find(entry => entry.relPath === relPath);
				await runGitOp(watchScope, 'isConfiguring', async () => {
					try {
						await ws.http('git:remove-remote', { projectId, name, repoPath: nested?.path });
						await loadBranches();
						if (nested) await loadNestedRemotes(nested);
					} catch (err) {
						debug.error('git', 'Failed to remove remote:', err);
					}
				}, nested?.path);
			}
		});
	}

	async function handleNestedFetchRemote(remote: string, relPath: string) {
		const nestedPath = branchInfo?.nested?.find(entry => entry.relPath === relPath)?.path;
		await runGitOp(watchScope, 'isFetching', async () => {
		try {
			const result = await ws.http('git:fetch', { projectId, remote, repoPath: nestedPath });
			showSuccess('Fetched', result.message.trim() || `${remote} is up to date.`);
			await loadBranches();
		} catch (err) {
			debug.error('git', 'Failed to fetch remote:', err);
			showError('Could not fetch', err instanceof Error ? err.message : undefined);
		}
		}, nestedPath, remote);
	}

	interface BranchCommitState {
		commits: GitCommit[];
		isLoading: boolean;
		hasMore: boolean;
		skip: number;
	}
	interface BranchCommitFileState {
		files: GitFileDiff[];
		isLoading: boolean;
	}

	let expandedBranches = $state<Set<string>>(new Set());
	let branchCommitState = $state<Record<string, BranchCommitState>>({});
	let expandedBranchCommits = $state<Set<string>>(new Set());
	let branchCommitFileState = $state<Record<string, BranchCommitFileState>>({});

	// Contributor state
	interface ContributorEntry {
		/** Grouping key: lowercased email when present, else author name. */
		key: string;
		name: string;
		email: string;
		count: number;
		/** ISO date of this contributor's most recent commit (for "active X ago"). */
		lastDate: string;
	}
	let contributors = $state<ContributorEntry[]>([]);
	// Total commits sampled (denominator for each contributor's share %).
	let contributorTotal = $state(0);
	// A contributor's own commits, read when their row is expanded and keyed like
	// `contributorVisible` (`key`, or `<relPath>:key` for a sub-repo). `null`
	// while loading. The full sample used to ride along with every contributors
	// refresh just in case a row was expanded.
	let contributorCommitsCache = $state<Record<string, GitCommit[] | null>>({});
	let expandedContributors = $state<Set<string>>(new Set());
	let isContributorsLoading = $state(false);

	// Nested contributors state
	let nestedContributors = $state<Record<string, ContributorEntry[]>>({});
	let nestedContributorTotal = $state<Record<string, number>>({});
	let nestedIsContributorsLoading = $state<Record<string, boolean>>({});

	// How many of a contributor's commits are rendered. Paginated client-side
	// from the in-memory sample (same page size as the Branches commit list) so a
	// prolific author doesn't mount hundreds of rows at once.
	const CONTRIBUTOR_COMMIT_PAGE_SIZE = 8;
	let contributorVisible = $state<Record<string, number>>({});

	function toggleContributor(key: string, scope?: { relPath: string; path: string }) {
		const scopedKey = scope ? `${scope.relPath}:${key}` : key;
		const next = new Set(expandedContributors);
		if (next.has(scopedKey)) {
			next.delete(scopedKey);
		} else {
			next.add(scopedKey);
			if (!contributorVisible[scopedKey]) {
				contributorVisible = { ...contributorVisible, [scopedKey]: CONTRIBUTOR_COMMIT_PAGE_SIZE };
			}
			void loadContributorCommits(scopedKey, key, scope?.path);
		}
		expandedContributors = next;
	}

	async function loadContributorCommits(scopedKey: string, key: string, repoPath?: string) {
		if (!projectId || contributorCommitsCache[scopedKey] !== undefined) return;
		const requestProjectId = projectId;
		contributorCommitsCache = { ...contributorCommitsCache, [scopedKey]: null };
		try {
			const commits = await ws.http('git:list-contributor-commits', { projectId, key, repoPath });
			if (requestProjectId !== projectId) return;
			contributorCommitsCache = { ...contributorCommitsCache, [scopedKey]: commits };
		} catch (err) {
			debug.error('git', 'Failed to load contributor commits:', err);
			if (requestProjectId === projectId) {
				contributorCommitsCache = { ...contributorCommitsCache, [scopedKey]: [] };
			}
		}
	}

	/** Re-read the commits of every expanded contributor (after a refresh). */
	function reloadExpandedContributorCommits() {
		contributorCommitsCache = {};
		for (const scopedKey of expandedContributors) {
			const nested = branchInfo?.nested?.find((n) => scopedKey.startsWith(`${n.relPath}:`));
			const key = nested ? scopedKey.slice(nested.relPath.length + 1) : scopedKey;
			void loadContributorCommits(scopedKey, key, nested?.path);
		}
	}

	function loadMoreContributorCommits(key: string) {
		const current = contributorVisible[key] ?? CONTRIBUTOR_COMMIT_PAGE_SIZE;
		contributorVisible = { ...contributorVisible, [key]: current + CONTRIBUTOR_COMMIT_PAGE_SIZE };
	}

	function contributorCommits(scopedKey: string): GitCommit[] {
		return contributorCommitsCache[scopedKey] ?? [];
	}

	// Tab system (like Files panel)
	interface DiffTab {
		id: string;
		filePath: string;
		fileName: string;
		section: string;
		diff: GitFileDiff | null;
		diffs: GitFileDiff[];
		isLoading: boolean;
		commitHash?: string;
		status?: string;
		/** Saved diff-editor scroll, used to restore on re-open after refresh/switch. */
		scrollTop?: number;
	}

	// Per-view tab isolation — each view (Changes, History, Branches, More) has its own tabs
	const _tabStore: Record<string, DiffTab[]> = { changes: [], log: [], branches: [], more: [], host: [] };
	const _activeTabStore: Record<string, string | null> = { changes: null, log: null, branches: null, more: null, host: null };
	const _viewModeStore: Record<string, 'list' | 'diff'> = { changes: 'list', log: 'list', branches: 'list', more: 'list', host: 'list' };

	let openTabs = $state<DiffTab[]>([]);
	let activeTabId = $state<string | null>(null);

	const activeTab = $derived(openTabs.find(t => t.id === activeTabId) || null);

	// Latest diff-editor scroll for the active tab. Kept as a plain (non-reactive)
	// ref so high-frequency scroll events don't churn `openTabs`; the snapshot
	// provider reads it on demand and `markGitUiDirty()` (debounced) persists it.
	let liveDiffScroll: { tabId: string | null; top: number } = { tabId: null, top: 0 };

	function handleDiffScroll(top: number) {
		liveDiffScroll = { tabId: activeTabId, top };
		markGitUiDirty();
	}

	/** Current scroll of the active diff tab — live value if we have one, else the saved one. */
	function activeDiffScrollTop(): number {
		if (activeTab && liveDiffScroll.tabId === activeTab.id) return liveDiffScroll.top;
		return activeTab?.scrollTop ?? 0;
	}

	function switchToView(newView: typeof activeView) {
		// Save current view's tab state
		_tabStore[activeView] = openTabs;
		_activeTabStore[activeView] = activeTabId;
		_viewModeStore[activeView] = viewMode;
		// Restore target view's tab state
		openTabs = _tabStore[newView] || [];
		activeTabId = _activeTabStore[newView] || null;
		viewMode = _viewModeStore[newView] || 'list';
		activeView = newView;
		// Remember which view this project is on (per-project, server-persisted).
		markGitUiDirty();
	}

	function resetAllViewTabs() {
		for (const key of Object.keys(_tabStore)) {
			_tabStore[key] = [];
			_activeTabStore[key] = null;
			_viewModeStore[key] = 'list';
		}
		openTabs = [];
		activeTabId = null;
		viewMode = 'list';
	}

	// Diff state
	const isDiffLoading = $state(false);

	// Log state
	let commits = $state<GitCommit[]>([]);
	let nestedCommits = $state<Record<string, GitCommit[]>>({});
	let isLogLoading = $state(false);
	let nestedIsLogLoading = $state<Record<string, boolean>>({});
	let logHasMore = $state(false);
	let nestedLogHasMore = $state<Record<string, boolean>>({});
	let logSkip = $state(0);
	let nestedLogSkip = $state<Record<string, number>>({});
	// Commits reachable from the log's current scope, which is what the client-side
	// filters are narrowing — not the number loaded so far.
	let logTotal = $state(0);
	// Set when a page fails so the filter scan below can't retry it forever.
	let logLoadFailed = $state(false);

	// A commit detail to re-open once the log finishes loading (per-project restore).
	let pendingSelectedCommitHash = $state<string | null>(null);
	// A diff tab to re-open once its data source is loaded (per-project restore):
	// for changes sections, once git status is in; for commit files, once the
	// commit detail's file list is fetched.
	let pendingActiveDiff = $state<GitActiveDiff | null>(null);

	// ============================
	// History search & filter
	// ============================

	// Search, author and period run over loaded commits; only the branch scope is
	// a server-side query, so changing it re-fetches.
	const historyAuthors = $derived(
		[...new Set([...commits, ...Object.values(nestedCommits).flat()].map(c => c.author))]
			.sort((a, b) => a.localeCompare(b))
	);

	const hasHistoryFilter = $derived(
		historySearchTerm.trim() !== '' || historyAuthorFilter !== 'all' || historyDateFrom !== '' || historyDateTo !== '' || historyBranchFilter !== 'current'
	);

	// Only the client-side filters need more pages loaded; the branch scope is
	// already a server-side query, so switching it just paginates as usual.
	const historyNeedsScan = $derived(
		historySearchTerm.trim() !== '' || historyAuthorFilter !== 'all' || historyDateFrom !== '' || historyDateTo !== ''
	);

	const historyBranchOptions = $derived(branchInfo?.local.map(b => b.name) ?? []);

	/**
	 * Scope params for `git:log`. A named branch belongs to the main repo, so
	 * sub-repos follow only `all` — their refs are their own and the parent's
	 * branch name usually doesn't resolve there.
	 */
	function historyLogScope(nested = false): { branch?: string; allBranches?: boolean } {
		if (historyBranchFilter === 'all') return { allBranches: true };
		if (historyBranchFilter === 'current' || nested) return {};
		return { branch: historyBranchFilter };
	}

	function matchesHistorySearch(c: GitCommit, q: string): boolean {
		if (!q) return true;
		const lower = q.toLowerCase();
		return (
			c.message.toLowerCase().includes(lower) ||
			c.author.toLowerCase().includes(lower) ||
			c.authorEmail.toLowerCase().includes(lower) ||
			c.hash.toLowerCase().includes(lower) ||
			c.hashShort.toLowerCase().includes(lower) ||
			(c.refs?.join(' ').toLowerCase().includes(lower) ?? false)
		);
	}

	/** Local midnight bounds for the `yyyy-mm-dd` range inputs; `to` is inclusive. */
	const historyDateBounds = $derived.by(() => {
		const parse = (value: string, endOfDay: boolean) => {
			if (!value) return null;
			const [y, m, d] = value.split('-').map(Number);
			if (!y || !m || !d) return null;
			return endOfDay
				? new Date(y, m - 1, d, 23, 59, 59, 999).getTime()
				: new Date(y, m - 1, d).getTime();
		};
		return { from: parse(historyDateFrom, false), to: parse(historyDateTo, true) };
	});

	function matchesHistoryDate(c: GitCommit, bounds: { from: number | null; to: number | null }): boolean {
		if (bounds.from === null && bounds.to === null) return true;
		const t = new Date(c.date).getTime();
		if (Number.isNaN(t)) return true;
		if (bounds.from !== null && t < bounds.from) return false;
		if (bounds.to !== null && t > bounds.to) return false;
		return true;
	}

	function applyHistoryFilters(list: GitCommit[]): GitCommit[] {
		const q = historySearchTerm.trim();
		const authorF = historyAuthorFilter;
		const bounds = historyDateBounds;
		if (!q && authorF === 'all' && bounds.from === null && bounds.to === null) return list;
		return list.filter(c =>
			matchesHistorySearch(c, q) &&
			(authorF === 'all' || c.author === authorF) &&
			matchesHistoryDate(c, bounds)
		);
	}

	const filteredCommits = $derived(applyHistoryFilters(commits));

	function filteredNestedCommits(nested: GitNestedRepoInfo): GitCommit[] {
		return applyHistoryFilters(nestedCommits[nested.relPath] || []);
	}

	function resetHistoryFilters() {
		historySearchQuery = '';
		historySearchTerm = '';
		historyAuthorFilter = 'all';
		historyDateFrom = '';
		historyDateTo = '';
		historyBranchFilter = 'current';
		prevHistoryBranchFilter = 'current';
		showHistoryFilterMenu = false;
	}

	/** Explicit "load more" — also clears the latch that halted the background scan. */
	function loadMoreLog() {
		logLoadFailed = false;
		void loadLog();
	}

	function clearHistoryFilters() {
		const needsReload = historyBranchFilter !== 'current';
		resetHistoryFilters();
		if (needsReload) void refreshAllLogs();
	}

	let prevHistoryBranchFilter = $state<string>('current');
	$effect(() => {
		const current = historyBranchFilter;
		if (!hasActiveProject || !projectId) return;
		if (current !== prevHistoryBranchFilter) {
			prevHistoryBranchFilter = current;
			void refreshAllLogs();
		}
	});

	// Commit detail state — when set, History view shows a per-commit file list
	// instead of the commit log. Cleared via the back button.
	let selectedCommit = $state<{
		hash: string;
		hashShort: string;
		message: string;
		author: string;
		body: string;
		files: GitFileDiff[];
		isLoading: boolean;
		/** Set when the commit belongs to a sub-repo, so a refresh re-reads it there. */
		repoPath?: string;
	} | null>(null);

	// Conflict state
	let conflictFiles = $state<GitConflictFile[]>([]);
	let isConflictLoading = $state(false);
	let conflictInitialPath = $state<string | null>(null);
	/**
	 * In-progress merge/rebase/cherry-pick for the OUTER repo. Nested repos carry
	 * their own state in `nestedOperations`, keyed by relPath — a project can be
	 * mid-rebase in a sub-repo while the outer tree is perfectly clean.
	 */
	let operationState = $state<GitOperationState | null>(null);
	let nestedOperations = $state<Record<string, GitOperationState>>({});

	/**
	 * Operation state for the repo the resolver is focused on. A conflict inside a
	 * sub-repo must be labelled with that sub-repo's rebase, not the outer one's.
	 */
	const resolverOperation = $derived.by(() => {
		const focusedPath = conflictInitialPath || conflictFiles[0]?.path;
		const nested = focusedPath
			? branchInfo?.nested?.find((n) => focusedPath.startsWith(n.relPath + '/'))
			: undefined;
		return nested ? (nestedOperations[nested.relPath] ?? null) : operationState;
	});

	/**
	 * Where a push actually lands, per git's own config. Shown on the Push button
	 * so the destination is visible before the click rather than after it.
	 */
	let pushTarget = $state<GitPushTarget | null>(null);

	// Reflog state
	let showReflog = $state(false);
	let reflogEntries = $state<GitReflogEntry[]>([]);
	let reflogRepoPath = $state<string | null>(null);
	let isReflogLoading = $state(false);

	// ============================
	// Staleness tracking
	// ============================
	//
	// Every slice of git data the panel renders, and whether the last git event
	// invalidated it. A slice that is on screen is re-read straight away; one
	// that is hidden is re-read the moment its view is opened.
	//
	// This replaced a single ad-hoc `logStale` flag plus a per-view "have I
	// loaded this yet" test. Those two only ever covered the main repo's commit
	// list, which is why every other derived slice — the commit list under an
	// expanded branch, an open commit's file list, a sub-repo's history, the
	// remotes of a sub-repo — kept rendering whatever it had fetched the first
	// time, no matter how much the repository moved underneath it.
	type GitSection =
		| 'status'
		| 'branches'
		| 'remotes'
		| 'log'
		| 'stash'
		| 'tags'
		| 'contributors'
		| 'conflicts';

	const ALL_GIT_SECTIONS: GitSection[] = [
		'status',
		'branches',
		'remotes',
		'log',
		'stash',
		'tags',
		'contributors',
		'conflicts'
	];

	let staleSections = $state<Set<GitSection>>(new Set());

	function markGitSectionsStale(sections: readonly GitSection[] = ALL_GIT_SECTIONS): void {
		const next = new Set(staleSections);
		for (const section of sections) next.add(section);
		staleSections = next;
	}

	function clearGitSectionStale(...sections: readonly GitSection[]): void {
		if (sections.every((section) => !staleSections.has(section))) return;
		const next = new Set(staleSections);
		for (const section of sections) next.delete(section);
		staleSections = next;
	}

	/** True when `section` must be re-read before it can be trusted on screen. */
	function isGitSectionStale(section: GitSection): boolean {
		return staleSections.has(section);
	}

	// Container width for responsive layout (same threshold as Files: 800)
	let containerRef = $state<HTMLDivElement | null>(null);
	let containerWidth = $state(0);
	let leftPanelWidth = $state(256); // default w-64
	let isResizing = $state(false);
	const TWO_COLUMN_THRESHOLD = $derived(rem(46));
	const isTwoColumnMode = $derived(containerWidth >= TWO_COLUMN_THRESHOLD);

	// Track last project for re-fetch
	// The workspace the panel last reset for. Keyed on the scope, not the project:
	// a worktree switch keeps the project id, so keying on it left the panel
	// showing the previous tree's repository until it was remounted.
	let lastProjectId = $state('');
	let lastGitScope = $state('');

	// (File watcher subscription managed by $effect with auto-cleanup)

	// Active diff file path (for highlighting in list)
	const activeFilePath = $derived(activeTab?.filePath || null);

	// ============================
	// Confirm Dialog State
	// ============================
	let showConfirmDialog = $state(false);
	let confirmConfig = $state({
		title: '',
		message: '',
		type: 'warning' as 'info' | 'warning' | 'error' | 'success',
		confirmText: 'Confirm',
		cancelText: 'Cancel',
		inputValue: undefined as string | undefined,
		inputPlaceholder: 'Enter value...',
		onConfirm: (_value?: string) => {}
	});

	function requestConfirm(config: {
		title: string;
		message: string;
		type?: 'info' | 'warning' | 'error' | 'success';
		confirmText?: string;
		cancelText?: string;
		inputValue?: string;
		inputPlaceholder?: string;
		onConfirm: (value?: string) => void;
	}) {
		confirmConfig = {
			title: config.title,
			message: config.message,
			type: config.type || 'warning',
			confirmText: config.confirmText || 'Confirm',
			cancelText: config.cancelText || 'Cancel',
			inputValue: config.inputValue,
			inputPlaceholder: config.inputPlaceholder || 'Enter value...',
			onConfirm: config.onConfirm
		};
		showConfirmDialog = true;
	}

	function closeConfirmDialog() {
		showConfirmDialog = false;
	}

	// ============================
	// Git Init
	// ============================

	async function handleInit() {
		await runGitOp(watchScope, 'isConfiguring', async () => {
		isInitializing = true;
		try {
			await ws.http('git:init', { projectId, defaultBranch: 'main' });
			await loadAll();
		} catch (err) {
			debug.error('git', 'Git init failed:', err);
			showError('Could not start a repository', err instanceof Error ? err.message : undefined);
		} finally {
			isInitializing = false;
		}
		});
	}

	// ============================
	// Data Loading
	// ============================

	/**
	 * Load everything the panel needs for the active project.
	 *
	 * `registerPanelLoad` is set for a project switch so the panel shows the
	 * shared loading overlay for the whole fetch — the panel is revealed before
	 * its data arrives, and without it the user would read the empty state
	 * ("Not a git repository") as the answer. Background refreshes pass false:
	 * they must never blank a panel that already has data on screen.
	 */
	async function loadAll(registerPanelLoad = false) {
		if (!hasActiveProject || !projectId) return;
		const releasePanel = registerPanelLoad ? beginPanelLoad('git') : null;
		isLoading = true;
		try {
			// Stash + tags are loaded here too (not just lazily on their view) so the
			// Stash/Tags badge counts are correct immediately after a switch/refresh,
			// not only once the user opens those views.
			await Promise.all([loadStatus({ force: false }), loadBranches(), loadRemotes(), loadStash(), loadTags(), loadContributors()]);
			// Both depend on what `loadBranches` just produced.
			await Promise.all([loadOperationState(), loadPushTarget()]);
		} catch (err) {
			debug.error('git', 'Failed to load git data:', err);
		} finally {
			isLoading = false;
			releasePanel?.();
		}
	}

	/**
	 * Read `git status` into the panel. Event-driven refreshes share the read the
	 * file tree's badges make for the same change (`force: false`); everything
	 * else — the panel's own actions, an explicit reload — reads fresh.
	 */
	async function loadStatus(options: { force?: boolean } = { force: true }) {
		if (!projectId) return;
		const requestProjectId = projectId;
		try {
			const data = await loadGitStatus(projectId, options);
			// Drop a response that outlived its project — otherwise the previous
			// project's changes render under the new project's header.
			if (requestProjectId !== projectId) return;
			isRepo = data.isRepo;
			statusLoaded = true;
			if (data.isRepo) {
				gitStatus = {
					staged: data.staged,
					unstaged: data.unstaged,
					untracked: data.untracked,
					conflicted: data.conflicted
				};
			} else {
				gitStatus = { staged: [], unstaged: [], untracked: [], conflicted: [] };
			}
		} catch (err) {
			debug.error('git', 'Failed to load status:', err);
			// Still mark it answered: leaving it false would pin the panel on
			// "Loading..." with no way out short of switching projects.
			if (requestProjectId === projectId) statusLoaded = true;
		}
	}

	async function loadBranches(remote?: string): Promise<GitBranchInfo | null> {
		if (!projectId) return null;
		const useRemote = remote ?? selectedRemote;
		const token = ++branchesLoadToken;
		isLoadingBranches = true;
		try {
			const data = await ws.http('git:branches', { projectId, selectedRemote: useRemote }) as GitBranchInfo;
			if (token !== branchesLoadToken) return null; // stale — newer load in flight
			branchInfo = data;
			return data;
		} catch (err) {
			debug.error('git', 'Failed to load branches:', err);
			return null;
		} finally {
			if (token === branchesLoadToken) isLoadingBranches = false;
		}
	}

	async function loadRemotes() {
		if (!projectId) return;
		try {
			const list = await ws.http('git:remotes', { projectId });
			remotes = list;
			// Remotes decide which service and account the host view reads.
			void gitHostingStore.load({ fresh: true });
			// Only restore from localStorage if current selection is empty or invalid
			// (otherwise we'd overwrite the user's just-clicked star with the stale saved value)
			if (!selectedRemote || !list.find(r => r.name === selectedRemote)) {
				loadSelectedRemote(projectId);
				if (list.length > 0 && !list.find(r => r.name === selectedRemote)) {
					selectedRemote = list[0].name;
				}
			}
		} catch (err) {
			debug.error('git', 'Failed to load remotes:', err);
		}
	}

	async function loadNestedRemotes(nested: GitNestedRepoInfo) {
		if (!projectId) return;
		try {
			const list = await ws.http('git:remotes', { projectId, repoPath: nested.path });
			nestedRemotesList = { ...nestedRemotesList, [nested.relPath]: list };
		} catch (err) {
			debug.error('git', 'Failed to load nested remotes:', err);
		}
	}

	async function loadLog(reset = false, limit = 50) {
		if (!projectId) return;
		// Guard against concurrent loads. On restore both the explicit load and the
		// reactive view effect can fire for the same view; without this they'd
		// double-fetch (and a failed first attempt is what intermittently left the
		// History view stuck on "No commits yet").
		if (isLogLoading) return;
		isLogLoading = true;
		try {
			if (reset) {
				logSkip = 0;
				commits = [];
				logTotal = 0;
				logLoadFailed = false;
			}
			const data = await ws.http('git:log', { projectId, limit, skip: logSkip, ...historyLogScope() });
			if (reset) {
				commits = data.commits;
			} else {
				commits = [...commits, ...data.commits];
			}
			logHasMore = data.hasMore;
			logTotal = data.total;
			logSkip += data.commits.length;

			// Re-open a previously-selected commit detail for this project, once
			// its entry is present in the loaded log (lazy restore).
			if (pendingSelectedCommitHash) {
				const hash = pendingSelectedCommitHash;
				pendingSelectedCommitHash = null;
				if (commits.some(c => c.hash === hash)) {
					viewCommitDiff(hash);
				}
			}
		} catch (err) {
			logLoadFailed = true;
			debug.error('git', 'Failed to load log:', err);
		} finally {
			isLogLoading = false;
		}
	}

	/**
	 * Search, author and period match against commits already in memory, so a
	 * filter pulls further pages in the background.
	 *
	 * Both guards are load-bearing. `logLoadFailed` stops the scan on the first
	 * failed page: the effect tracks `isLogLoading`, so without it a page that
	 * throws re-triggers the effect the moment it settles and the panel retries
	 * four times a second forever. The cap stops a one-character search from
	 * walking an entire long-lived history, each page also paying a full
	 * `rev-list --count` on the server. Pages are much larger than the ones
	 * scrolling asks for: each one re-renders the list, so 50 at a time flickers.
	 */
	const HISTORY_SCAN_LIMIT = 1000;
	const HISTORY_SCAN_PAGE = 500;
	const historyScanCapped = $derived(historyNeedsScan && logHasMore && commits.length >= HISTORY_SCAN_LIMIT);
	// Stays true for the whole scan, so the empty state doesn't blink its message
	// and its button in and out once per page.
	const historyScanning = $derived(historyNeedsScan && logHasMore && !logLoadFailed && !historyScanCapped);

	$effect(() => {
		if (!historyNeedsScan || !logHasMore || isLogLoading || logLoadFailed) return;
		if (commits.length === 0 || commits.length >= HISTORY_SCAN_LIMIT) return;
		const t = setTimeout(() => void loadLog(false, HISTORY_SCAN_PAGE), 150);
		return () => clearTimeout(t);
	});

	async function loadNestedLog(relPath: string, repoPath: string, reset = false) {
		if (!projectId) return;
		if (nestedIsLogLoading[relPath]) return;

		nestedIsLogLoading = { ...nestedIsLogLoading, [relPath]: true };
		try {
			const currentSkip = reset ? 0 : (nestedLogSkip[relPath] || 0);
			const data = await ws.http('git:log', { projectId, repoPath, limit: 50, skip: currentSkip, ...historyLogScope(true) });
			if (reset) {
				nestedCommits = { ...nestedCommits, [relPath]: data.commits };
				nestedLogSkip = { ...nestedLogSkip, [relPath]: data.commits.length };
			} else {
				const prev = nestedCommits[relPath] || [];
				nestedCommits = { ...nestedCommits, [relPath]: [...prev, ...data.commits] };
				nestedLogSkip = { ...nestedLogSkip, [relPath]: currentSkip + data.commits.length };
			}
			nestedLogHasMore = { ...nestedLogHasMore, [relPath]: data.hasMore };
		} catch (err) {
			debug.error('git', `Failed to load nested log for ${relPath}:`, err);
		} finally {
			nestedIsLogLoading = { ...nestedIsLogLoading, [relPath]: false };
		}
	}

	// Reload the log now if History is visible; otherwise just flag it stale
	// so the tab-switch effect re-fetches on the next visit instead of
	// trusting the cached `commits` array.
	async function refreshLogIfVisible() {
		markGitSectionsStale(['log']);
		if (activeView === 'log') await refreshAllLogs();
	}

	/**
	 * Re-read the commit list for the main repo and every expanded sub-repo.
	 *
	 * Sub-repo history used to be refreshed only while History was the active
	 * view: the staleness flag it fell back to otherwise was read solely by the
	 * main repo's loader, so a sub-repo's commit list survived every subsequent
	 * visit unchanged. Marking the section carries the sub-repos with it now.
	 */
	async function refreshAllLogs() {
		if (activeView !== 'log') {
			markGitSectionsStale(['log']);
			return;
		}
		clearGitSectionStale('log');
		await loadLog(true);
		if (branchInfo?.nested) {
			for (const nested of branchInfo.nested) {
				const isCollapsed = nestedReposCollapsed[nested.relPath] !== undefined
					? nestedReposCollapsed[nested.relPath]
					: true;
				if (!isCollapsed) {
					await loadNestedLog(nested.relPath, nested.path, true);
				}
			}
		}
	}

	/**
	 * Re-read the commit list behind every branch the user has expanded in the
	 * Branches view, keeping however many pages they had already loaded.
	 *
	 * Nothing refreshed these before: once expanded, a branch's commits were
	 * fetched once and then frozen, so a commit made on that branch from a
	 * terminal never appeared under it.
	 */
	async function refreshExpandedBranchCommits(): Promise<void> {
		if (expandedBranches.size === 0) return;

		// Walk the branch lists rather than parsing the composite state keys, so
		// the key format stays an implementation detail of `branchCommitStateKey`.
		const expandedTargets: { branchName: string; repoPath?: string }[] = [];
		const collectExpanded = (branches: GitBranch[] | undefined, repoPath?: string) => {
			for (const branch of branches ?? []) {
				if (expandedBranches.has(branchCommitStateKey(branch.name, repoPath))) {
					expandedTargets.push({ branchName: branch.name, repoPath });
				}
			}
		};
		collectExpanded(branchInfo?.local);
		collectExpanded(branchInfo?.remote);
		for (const nested of branchInfo?.nested ?? []) {
			collectExpanded(nested.info.local, nested.path);
			collectExpanded(nested.info.remote, nested.path);
		}

		for (const target of expandedTargets) {
			const stateKey = branchCommitStateKey(target.branchName, target.repoPath);
			const loadedCount = branchCommitState[stateKey]?.commits.length ?? 0;
			if (loadedCount === 0) continue;
			// Re-read exactly as many commits as were on screen, so a refresh never
			// collapses a list the user had paged through.
			await loadBranchCommits(target.branchName, true, target.repoPath, loadedCount);
		}
	}

	/**
	 * Re-read the open commit detail. An amend or a rebase rewrites the commit
	 * under the same position in the log, and can remove it entirely — in which
	 * case the detail is closed rather than left showing a commit that is gone.
	 */
	async function refreshSelectedCommit(): Promise<void> {
		const open = selectedCommit;
		if (!open || !projectId) return;
		try {
			const res = await ws.http('git:diff-commit', {
				projectId,
				commitHash: open.hash,
				repoPath: open.repoPath
			});
			if (selectedCommit?.hash !== open.hash) return;
			selectedCommit = { ...selectedCommit, files: res.files, body: res.body, isLoading: false };
		} catch {
			if (selectedCommit?.hash !== open.hash) return;
			// Close the detail only when the commit really is gone — the log has
			// already been re-read at this point, so its absence there is the
			// answer. A transient failure keeps what is on screen instead.
			const stillInLog = open.repoPath
				? Object.values(nestedCommits).some((list) => list.some((c) => c.hash === open.hash))
				: commits.some((c) => c.hash === open.hash);
			if (!stillInLog) selectedCommit = null;
		}
	}

	/** Re-read the remotes of every sub-repo whose remote list is on screen. */
	async function refreshNestedRemotes(): Promise<void> {
		if (!branchInfo?.nested) return;
		for (const nested of branchInfo.nested) {
			if (!nestedRemotesList[nested.relPath]) continue;
			await loadNestedRemotes(nested);
		}
	}

	/** Re-read the file list of every expanded stash entry. */
	async function refreshExpandedStashFiles(): Promise<void> {
		if (expandedStashes.size === 0) return;
		for (const entry of stashEntries) {
			if (!expandedStashes.has(getStashKey(entry))) continue;
			await loadStashFiles(entry);
		}
	}

	async function loadConflicts() {
		if (!projectId) return;
		isConflictLoading = true;
		try {
			conflictFiles = await ws.http('git:conflict-files', { projectId });
		} catch (err) {
			debug.error('git', 'Failed to load conflicts:', err);
		} finally {
			isConflictLoading = false;
		}
	}

	/**
	 * Read the in-progress operation for the outer repo and every nested one.
	 * Cheap enough to run on each status refresh: it is a handful of `.git` file
	 * reads plus one `git diff --name-only`.
	 */
	async function loadOperationState() {
		if (!projectId) return;
		const requestProjectId = projectId;
		try {
			const outer = await ws.http('git:operation-state', { projectId });
			if (requestProjectId !== projectId) return;
			operationState = outer;
		} catch (err) {
			debug.error('git', 'Failed to load operation state:', err);
			operationState = null;
		}

		const nested = branchInfo?.nested ?? [];
		if (nested.length === 0) {
			nestedOperations = {};
			return;
		}

		const next: Record<string, GitOperationState> = {};
		await Promise.all(
			nested.map(async (repo) => {
				try {
					const state = await ws.http('git:operation-state', {
						projectId,
						repoPath: repo.path
					});
					if (state.operation || state.stashConflict) next[repo.relPath] = state;
				} catch {
					// A sub-repo we cannot read has nothing to show a banner for.
				}
			})
		);
		if (requestProjectId !== projectId) return;
		nestedOperations = next;
	}

	async function loadPushTarget() {
		if (!projectId) return;
		const requestProjectId = projectId;
		try {
			const target = await ws.http('git:push-target', { projectId });
			if (requestProjectId !== projectId) return;
			pushTarget = target;
		} catch (err) {
			debug.error('git', 'Failed to resolve push target:', err);
			pushTarget = null;
		}
	}

	/** `owner/repo/branch` for a URL remote, `remote/branch` otherwise. */
	function describePushTarget(target: GitPushTarget): string {
		const remote = target.isUrl ? shortRemoteLabel(target.remote) : target.remote;
		return `${remote}/${target.remoteBranch}`;
	}

	/**
	 * Spelled out on the Push button. A branch under review often tracks somewhere
	 * other than the panel's selected remote, and the destination is not something
	 * the user should have to discover from the result.
	 */
	const pushDestinationLabel = $derived(
		pushTarget
			? pushTarget.hasUpstream
				? describePushTarget(pushTarget)
				: `${selectedRemote}/${pushTarget.branch} (new)`
			: ''
	);

	/**
	 * True when the push destination is not the obvious `<selected remote>/<same
	 * name>`. That is the state that used to be invisible and cost the user a
	 * stray branch in the main repository, so it gets a banner.
	 */
	const pushTargetDiffers = $derived.by(() => {
		if (!pushTarget?.hasUpstream) return false;
		return (
			pushTarget.isUrl ||
			pushTarget.remote !== selectedRemote ||
			pushTarget.remoteBranch !== pushTarget.branch
		);
	});

	// Upstream editor
	let showUpstreamModal = $state(false);
	let upstreamRemote = $state('');
	let upstreamBranch = $state('');

	function openUpstreamModal() {
		if (!branchInfo?.current) return;
		upstreamRemote =
			pushTarget && !pushTarget.isUrl ? pushTarget.remote : (remotes[0]?.name ?? 'origin');
		upstreamBranch = pushTarget?.remoteBranch || branchInfo.current;
		showUpstreamModal = true;
	}

	async function saveUpstream() {
		const branch = branchInfo?.current;
		if (!projectId || !branch || !upstreamRemote.trim()) return;
		await runGitOp(watchScope, 'isConfiguring', async () => {
			try {
				await ws.http('git:set-upstream', {
					projectId,
					branch,
					remote: upstreamRemote.trim(),
					remoteBranch: upstreamBranch.trim() || undefined
				});
				showUpstreamModal = false;
				await Promise.all([loadBranches(), loadPushTarget()]);
				showSuccess('Upstream updated', `${branch} now tracks ${upstreamRemote}/${upstreamBranch}.`);
			} catch (err) {
				showError(
					'Could not set the upstream',
					err instanceof Error ? err.message : undefined
				);
			}
		});
	}

	function clearUpstream() {
		if (!projectId || !branchInfo?.current) return;
		const branch = branchInfo.current;
		requestConfirm({
			title: 'Clear Upstream',
			message: `Stop "${branch}" from tracking anything? The next push will ask for a destination instead of using the current one.`,
			type: 'warning',
			confirmText: 'Clear',
			onConfirm: async () => {
				await runGitOp(watchScope, 'isConfiguring', async () => {
					try {
						await ws.http('git:unset-upstream', { projectId, branch });
						showUpstreamModal = false;
						await Promise.all([loadBranches(), loadPushTarget()]);
						showSuccess('Upstream cleared', `${branch} no longer tracks a remote branch.`);
					} catch (err) {
						showError(
							'Could not clear the upstream',
							err instanceof Error ? err.message : undefined
						);
					}
				});
			}
		});
	}

	/** Absolute path of the nested repo a conflict path belongs to, if any. */
	function nestedRepoPathFor(filePath: string): string | undefined {
		return branchInfo?.nested?.find((n) => filePath.startsWith(n.relPath + '/'))?.path;
	}

	/**
	 * Finish, skip or unwind the in-progress operation.
	 *
	 * These are the actions the panel was missing entirely: resolving every
	 * conflict during a rebase used to leave the repo mid-rebase with Abort as the
	 * only button, so the work had to be finished from a terminal.
	 */
	async function runOperationAction(
		action: 'continue' | 'skip' | 'abort',
		repoPath?: string
	) {
		if (!projectId) return;
		await runGitOp(watchScope, 'isResolving', async () => {
		try {
			if (action === 'abort') {
				await ws.http('git:abort-operation', { projectId, ...(repoPath && { repoPath }) });
				showConflictResolver = false;
			} else {
				const endpoint = action === 'continue' ? 'git:continue-operation' : 'git:skip-operation';
				const result = await ws.http(endpoint, { projectId, ...(repoPath && { repoPath }) });
				if (!result.success) {
					// git's failure here is usually an instruction ("nothing to commit,
					// use --skip"), so it belongs in front of the user verbatim.
					showError(
						action === 'continue' ? 'Could not continue' : 'Could not skip',
						result.message || 'git refused the operation.'
					);
				}
			}
			await loadAll();
			await loadConflicts();
			await loadOperationState();
			if (conflictFiles.length === 0) showConflictResolver = false;
		} catch (err) {
			debug.error('git', `Operation ${action} failed:`, err);
			showError(
				`Could not ${action}`,
				err instanceof Error ? err.message : undefined
			);
		}
		}, repoPath);
	}

	function confirmAbortOperation(state: GitOperationState, repoPath?: string) {
		const what = state.stashConflict
			? 'reset the working tree'
			: `abort the ${state.operation ?? 'operation'}`;
		requestConfirm({
			title: state.stashConflict ? 'Reset Working Tree' : `Abort ${state.operation ?? 'Operation'}`,
			message: state.stashConflict
				? 'Unwind the unmerged paths from the stash? Your stash entry is kept, so you can apply it again.'
				: `Are you sure you want to ${what}? Every conflict resolution you have made will be discarded.`,
			type: 'error',
			confirmText: state.stashConflict ? 'Reset' : 'Abort',
			onConfirm: () => void runOperationAction('abort', repoPath)
		});
	}

	async function loadReflog(repoPath?: string) {
		if (!projectId) return;
		isReflogLoading = true;
		try {
			reflogEntries = await ws.http('git:reflog', {
				projectId,
				limit: 100,
				...(repoPath && { repoPath })
			});
		} catch (err) {
			debug.error('git', 'Failed to load reflog:', err);
			showError('Could not read the reflog', err instanceof Error ? err.message : undefined);
		} finally {
			isReflogLoading = false;
		}
	}

	function openReflog(repoPath?: string) {
		reflogRepoPath = repoPath ?? null;
		showReflog = true;
		void loadReflog(repoPath);
	}

	/**
	 * Apply the newest stash without removing it. Offered from the More menu as
	 * the low-risk counterpart to Pop; per-entry Apply lives in the Stash list.
	 */
	async function applyLatestStash(repoPath?: string) {
		const entry = stashEntries.find((item) => (item.repoPath ?? undefined) === repoPath);
		if (!entry) {
			showError('No stash', 'There is nothing in the stash to apply.');
			return;
		}
		await handleStashRestore(entry, 'apply');
	}

	/** Recover an orphaned commit by branching at it — never by resetting onto it. */
	async function createBranchAtCommit(hash: string, name: string) {
		if (!projectId) return;
		await runGitOp(watchScope, 'isBranching', async () => {
			try {
				await ws.http('git:create-branch', {
					projectId,
					name,
					startPoint: hash,
					...(reflogRepoPath && { repoPath: reflogRepoPath })
				});
				showReflog = false;
				await loadAll();
				showSuccess('Branch created', `${name} now points at ${hash.slice(0, 7)}.`);
			} catch (err) {
				showError(
					'Could not create the branch',
					err instanceof Error ? err.message : undefined
				);
			}
		}, reflogRepoPath ?? undefined);
	}

	// ============================
	// Staging Actions
	// ============================

	// Files with a stage/unstage request in flight. Each of those costs a full
	// `loadStatus()`, which on Windows is slow enough (Bun.spawn + Defender
	// scanning .git/index) that an impatient second click on the same row
	// would queue a second round trip for work already under way. Guarding per
	// path rather than globally keeps staging several files in quick
	// succession working — dropping those clicks silently is worse than the
	// duplicate refresh it would avoid. Plain Set, not $state: nothing renders
	// from it, it is only read inside these handlers.
	const stagingFiles = new Set<string>();

	async function stageFile(path: string) {
		if (!projectId || stagingFiles.has(path)) return;
		stagingFiles.add(path);
		try {
			await ws.http('git:stage', { projectId, filePath: path });
			await loadStatus();
			await migrateActiveTabAfterStatusChange(path);
		} catch (err) {
			debug.error('git', 'Failed to stage file:', err);
			showError('Could not stage', err instanceof Error ? err.message : undefined);
		} finally {
			stagingFiles.delete(path);
		}
	}

	/** A row was ignored or untracked from its menu (see services/git/path-actions). */
	async function handlePathIgnored(path: string) {
		await loadStatus();
		await migrateActiveTabAfterStatusChange(path);
	}

	async function handleRemoveRemote(name: string) {
		requestConfirm({
			title: 'Remove Remote',
			message: `Disconnect remote "${name}"? This will not delete the remote repository itself.`,
			type: 'warning',
			confirmText: 'Remove',
			onConfirm: async () => {
				await runGitOp(watchScope, 'isConfiguring', async () => {
					try {
						await ws.http('git:remove-remote', { projectId, name });
						await loadRemotes();
					} catch (err) {
						debug.error('git', 'Failed to remove remote:', err);
					}
				});
			}
		});
	}

	async function handleSaveRemote() {
		if (!editingRemote || !editRemoteName.trim() || !editRemoteUrl.trim()) return;
		const oldName = editingRemote;
		const newName = editRemoteName.trim();
		const newUrl = editRemoteUrl.trim();
		await runGitOp(watchScope, 'isConfiguring', async () => {
		savingRemote = true;
		try {
			await ws.http('git:edit-remote', { projectId, oldName, newName, newUrl });
			showSuccess('Remote updated', `${oldName} → ${newName}`);
			editingRemote = null;
			editRemoteName = '';
			editRemoteUrl = '';
			await Promise.all([loadBranches(), loadRemotes()]);
		} catch (err) {
			debug.error('git', 'Failed to update remote:', err);
			showError('Could not update the remote', (err as Error).message);
		} finally {
			savingRemote = false;
		}
		});
	}

	// Mark a remote as the active one (drives branch ahead/behind, push target,
	// and the preferred clone/remote URL). Persisted via the selectedRemote effect.
	function setActiveRemote(name: string) {
		if (selectedRemote === name) return;
		selectedRemote = name;
		loadBranches(name);
	}

	async function handleFetchRemote(remote: string) {
		await runGitOp(watchScope, 'isFetching', async () => {
		try {
			const result = await ws.http('git:fetch', { projectId, remote });
			showSuccess('Fetched', result.message.trim() || `${remote} is up to date.`);
			await loadBranches();
		} catch (err) {
			debug.error('git', 'Failed to fetch remote:', err);
			showError('Could not fetch', err instanceof Error ? err.message : undefined);
		}
		}, undefined, remote);
	}

	async function handleAddRemote() {
		if (!newRemoteName.trim() || !newRemoteUrl.trim()) return;
		await runGitOp(watchScope, 'isConfiguring', async () => {
		addingRemote = true;
		try {
			await ws.http('git:add-remote', { projectId, name: newRemoteName.trim(), url: newRemoteUrl.trim() });
			showSuccess('Remote added', `${newRemoteName} → ${newRemoteUrl}`);
			newRemoteName = '';
			newRemoteUrl = '';
			showAddRemoteForm = false;
			await Promise.all([loadBranches(), loadRemotes()]);
		} catch (err) {
			debug.error('git', 'Failed to add remote:', err);
			showError('Could not add the remote', (err as Error).message);
		} finally {
			addingRemote = false;
		}
		});
	}

	async function handlePushBranch(branch: string, repoPath?: string) {
		await runGitOp(watchScope, 'isPushing', async () => {
		try {
			const result = await ws.http('git:push', { projectId, branch, remote: remoteFor(repoPath), repoPath });
			if (result.success) {
				showSuccess('Pushed', result.message.trim() || `Pushed ${branch}.`);
			} else {
				showError('Could not push', result.message);
			}
			await Promise.all([loadBranches(), loadPushTarget()]);
		} catch (err) {
			debug.error('git', 'Failed to push branch:', err);
			showError('Could not push', err instanceof Error ? err.message : undefined);
		}
		}, repoPath, branch);
	}

	/** Fast-forward a branch that is not checked out, without switching to it. */
	async function updateBranchFromRemote(name: string, repoPath?: string) {
		const pid = projectId;
		await runGitOp(watchScope, 'isPulling', async () => {
			try {
				const result = await ws.http('git:update-branch', { projectId: pid, branch: name, remote: remoteFor(repoPath), repoPath });
				await loadBranches();
				if (result.behind > 0) {
					showWarning('The branches have diverged', `${name} has ${result.ahead} commit(s) of its own and is ${result.behind} behind ${result.source}. Switch to it and pull to combine them.`);
					return;
				}
				await refreshExpandedBranchCommits();
				showSuccess('Branch updated', result.updated > 0
					? `${name} moved forward ${result.updated} commit${result.updated > 1 ? 's' : ''} to match ${result.source}.`
					: `${name} is already up to date with ${result.source}.`);
			} catch (err) {
				debug.error('git', 'Failed to update branch:', err);
				showError('Could not update the branch', err instanceof Error ? err.message : undefined);
			}
		}, repoPath, name);
	}

	// Push the current branch from the branch list. If the branch has
	// diverged from the remote (ahead AND behind, e.g. after undoing a
	// pushed commit), a normal push would be rejected — offer a force
	// push (with lease) instead, gated behind a confirmation modal.
	async function handlePushFromBranchList(branch: GitBranch, repoPath?: string) {
		if (!projectId) return;
		const info = repoPath
			? branchInfo?.nested?.find(n => n.path === repoPath)?.info
			: branchInfo;
		const pushed = info ? pushedBranchNamesFromInfo(info) : pushedBranchNames;
		const isDiverged = branch.isCurrent
			&& pushed.has(branch.name)
			&& (info?.ahead ?? 0) > 0
			&& (info?.behind ?? 0) > 0;
		if (isDiverged) {
			requestConfirm({
				title: 'Force Push',
				message: `"${branch.name}" has diverged from the remote (${info?.ahead} ahead, ${info?.behind} behind). A normal push would be rejected. Force push (with lease) to overwrite the remote?`,
				type: 'warning',
				confirmText: 'Force Push',
				onConfirm: () => void handlePushBranchForce(branch.name, repoPath)
			});
		} else {
			void handlePushBranch(branch.name, repoPath);
		}
	}

	async function handlePushBranchForce(branch: string, repoPath?: string) {
		// A nested repo pushes to its own selected remote, never the outer one's.
		const remote = remoteFor(repoPath);
		await runGitOp(watchScope, 'isPushing', async () => {
		try {
			const result = await ws.http('git:push-advanced', {
				projectId,
				mode: 'force-lease',
				remote,
				branch,
				repoPath
			});
			if (result.success) {
				await loadBranches();
				await loadTags();
				showSuccess('Force-pushed', `Force-pushed ${branch} to ${remote}.`);
			} else {
				showError('Could not force-push', result.message);
			}
		} catch (err) {
			debug.error('git', 'Force push from branch list failed:', err);
			showError('Could not force-push', err instanceof Error ? err.message : undefined);
		}
		}, repoPath, branch);
	}

	// Load all per-file diffs for a commit and open them as tabs so the
	// user can browse every changed file from the branch list without
	// expanding the commit first.
	async function handleViewCommitDiffs(commit: GitCommit, repoPath?: string) {
		if (!projectId) return;
		try {
			const { files: diffs } = await ws.http('git:diff-commit', { projectId, commitHash: commit.hash, repoPath });
			if (!diffs || diffs.length === 0) {
				showInfo('No changes', 'This commit has no file changes.');
				return;
			}
			const tabs: DiffTab[] = diffs.map(file => {
				const path = file.newPath || file.oldPath;
				const fileName = path.split(/[\\/]/).pop() || path;
				return {
					id: `commit:${commit.hash}:${path}`,
					filePath: path,
					fileName,
					section: 'commit',
					diff: file,
					diffs: [],
					isLoading: false,
					commitHash: commit.hash,
					status: file.status
				};
			});
			openTabs = tabs;
			activeTabId = tabs[0]?.id ?? null;
			if (!isTwoColumnMode) viewMode = 'diff';
			markGitUiDirty();
		} catch (err) {
			debug.error('git', 'Failed to load commit diffs:', err);
			showError('Could not load the changes', err instanceof Error ? err.message : undefined);
		}
	}

	async function handleCherryPick(hash: string, repoPath?: string) {
		await runGitOp(watchScope, 'isMoreBusy', async () => {
		try {
			const result = await ws.http('git:cherry-pick', { projectId, hashes: [hash], repoPath }) as { success: boolean; message: string };
			showInfo(result.success ? 'Cherry-picked' : 'Could not cherry-pick', result.message);
			if (result.success) {
				await loadBranches();
				await loadLog();
			}
		} catch (err) {
			debug.error('git', 'Failed to cherry-pick:', err);
		}
		}, repoPath);
	}

	// Told once per folder: in a project that keeps sub-repos on purpose the
	// answer is always the same, and Stage All is pressed all day.
	const notedSkippedRepos = new Set<string>();

	function noteSkippedRepos(skipped: string[], repoPath?: string) {
		const base = repoPath ?? watchScope;
		const fresh = skipped.filter(folder => !notedSkippedRepos.has(`${base}:${folder}`));
		if (fresh.length === 0) return;
		for (const folder of fresh) notedSkippedRepos.add(`${base}:${folder}`);
		showWarning(
			fresh.length === 1 ? 'One folder was left out' : `${fresh.length} Folders Were Left Out`,
			`${fresh.join(', ')}: ${fresh.length === 1 ? 'it has its' : 'each has its'} own git repository. Everything else was staged; stage ${fresh.length === 1 ? 'that one' : 'those'} from ${fresh.length === 1 ? 'its' : 'their'} own section below.`
		);
	}

	/** Make a sub-repo without commits an ordinary folder of the project. */
	function joinParentRepo(nested: GitNestedRepoInfo) {
		requestConfirm({
			title: 'Make Part Of This Project',
			message: `"${nested.relPath}" will become an ordinary folder, and its files can be committed with the project.\nNo file changes. Its own git data has no commits yet, and is moved to a backup rather than deleted.`,
			type: 'warning',
			confirmText: 'Make Part Of Project',
			onConfirm: async () => {
				await runGitOp(watchScope, 'isConfiguring', async () => {
					try {
						const { backupPath } = await ws.http('git:join-parent-repo', { projectId, repoPath: nested.path });
						await loadAll();
						showSuccess('Folder joined', `${nested.relPath} is now part of the project. Its old git data is in ${backupPath}`);
					} catch (err) {
						debug.error('git', 'Joining the parent repo failed:', err);
						showError('Could not join the folder', err instanceof Error ? err.message : undefined);
					}
				}, nested.path);
			}
		});
	}

	// The three bulk actions take an optional `repoPath` so a nested sub-repo
	// runs — and shows its spinner — independently of the outer repo. The busy
	// flag lives in the shared git-op store keyed by (watchScope, repoPath), the
	// same place push/pull/commit keep theirs, so a bulk stage started in one
	// workspace clears the right flag even if the user switches away mid-flight.
	//
	// The key is `watchScope`, not the raw project id: a worktree is its own
	// workspace, and the panel renders its flags from `getGitOps(watchScope)`.
	// Writing them under the project id left every spinner in a worktree dead —
	// the button stayed enabled through the whole request, so a second click
	// fired a second push.
	async function stageAll(repoPath?: string) {
		const pid = projectId;
		await runGitOp(watchScope, 'isStaging', async () => {
			try {
				const { skipped } = await ws.http('git:stage-all', { projectId: pid, repoPath });
				noteSkippedRepos(skipped, repoPath);
				await loadStatus();
				if (activeTab && activeTab.section !== 'commit') {
					await migrateActiveTabAfterStatusChange(activeTab.filePath);
				}
			} catch (err) {
				debug.error('git', 'Failed to stage all:', err);
				showError('Could not stage', err instanceof Error ? err.message : undefined);
			}
		}, repoPath);
	}

	async function unstageFile(path: string) {
		if (!projectId || stagingFiles.has(path)) return;
		stagingFiles.add(path);
		try {
			await ws.http('git:unstage', { projectId, filePath: path });
			await loadStatus();
			await migrateActiveTabAfterStatusChange(path);
		} catch (err) {
			debug.error('git', 'Failed to unstage file:', err);
			showError('Could not unstage', err instanceof Error ? err.message : undefined);
		} finally {
			stagingFiles.delete(path);
		}
	}

	async function unstageAll(repoPath?: string) {
		const pid = projectId;
		await runGitOp(watchScope, 'isStaging', async () => {
			try {
				await ws.http('git:unstage-all', { projectId: pid, repoPath });
				await loadStatus();
				if (activeTab && activeTab.section !== 'commit') {
					await migrateActiveTabAfterStatusChange(activeTab.filePath);
				}
			} catch (err) {
				debug.error('git', 'Failed to unstage all:', err);
				showError('Could not unstage', err instanceof Error ? err.message : undefined);
			}
		}, repoPath);
	}

	async function discardFile(path: string) {
		const fileName = path.split(/[\\/]/).pop() || path;
		requestConfirm({
			title: 'Discard Changes',
			message: `Discard changes to "${fileName}"? This cannot be undone.`,
			type: 'error',
			confirmText: 'Discard',
			onConfirm: async () => {
				await runGitOp(watchScope, 'isStaging', async () => {
					try {
						await ws.http('git:discard', { projectId, filePath: path });
						await loadStatus();
						await migrateActiveTabAfterStatusChange(path);
					} catch (err) {
						debug.error('git', 'Failed to discard file:', err);
						showError('Could not discard', err instanceof Error ? err.message : undefined);
					}
				});
			}
		});
	}

	async function discardAll(repoPath?: string) {
		requestConfirm({
			title: 'Discard All Changes',
			message: 'Discard ALL changes? This cannot be undone.',
			type: 'error',
			confirmText: 'Discard All',
			onConfirm: async () => {
				const pid = projectId;
				await runGitOp(watchScope, 'isStaging', async () => {
					try {
						await ws.http('git:discard-all', { projectId: pid, repoPath });
						await loadStatus();
						if (activeTab && activeTab.section !== 'commit') {
							await migrateActiveTabAfterStatusChange(activeTab.filePath);
						}
					} catch (err) {
						debug.error('git', 'Failed to discard all:', err);
						showError('Could not discard', err instanceof Error ? err.message : undefined);
					}
				}, repoPath);
			}
		});
	}

	// ============================
	// Commit
	// ============================

	/** Returns whether the commit landed, so the form only clears the message then. */
	async function handleCommit(message: string, repoPath?: string): Promise<boolean> {
		const pid = projectId;
		if (!pid) return false;
		let committed = false;
		await runGitOp(watchScope, 'isCommitting', async () => {
			try {
				await ws.http('git:commit', { projectId: pid, message, repoPath });
				committed = true;
				await loadAll();
				await refreshLogIfVisible();
			} catch (err) {
				debug.error('git', 'Commit failed:', err);
				showError('Could not commit', err instanceof Error ? err.message : undefined);
			}
		}, repoPath);
		return committed;
	}

	// ============================
	// Tab Operations
	// ============================

	function selectTab(id: string) {
		activeTabId = id;
		markGitUiDirty();
	}

	function closeTab(id: string) {
		const idx = openTabs.findIndex(t => t.id === id);
		if (idx === -1) return;
		openTabs = openTabs.filter(t => t.id !== id);
		if (activeTabId === id) {
			if (openTabs.length > 0) {
				const newIdx = Math.min(idx, openTabs.length - 1);
				activeTabId = openTabs[newIdx].id;
			} else {
				activeTabId = null;
				if (!isTwoColumnMode) viewMode = 'list';
			}
		}
		markGitUiDirty();
	}

	function closeAllTabs() {
		openTabs = [];
		activeTabId = null;
		if (!isTwoColumnMode) viewMode = 'list';
		markGitUiDirty();
	}

	// Drag-and-drop reorder state
	let dragSrcIndex = $state<number | null>(null);
	let dragOverIndex = $state<number | null>(null);

	function onTabDragStart(e: DragEvent, index: number) {
		dragSrcIndex = index;
		if (e.dataTransfer) {
			e.dataTransfer.effectAllowed = 'move';
			e.dataTransfer.setData('text/plain', String(index));
		}
	}

	function onTabDragOver(e: DragEvent, index: number) {
		e.preventDefault();
		if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
		dragOverIndex = index;
	}

	function onTabDragLeave() {
		dragOverIndex = null;
	}

	function onTabDrop(e: DragEvent, targetIndex: number) {
		e.preventDefault();
		const srcIdx = dragSrcIndex;
		dragSrcIndex = null;
		dragOverIndex = null;
		if (srcIdx === null || srcIdx === targetIndex) return;
		const newTabs = [...openTabs];
		const [moved] = newTabs.splice(srcIdx, 1);
		newTabs.splice(targetIndex, 0, moved);
		openTabs = newTabs;
	}

	function onTabDragEnd() {
		dragSrcIndex = null;
		dragOverIndex = null;
	}

	// After stage/unstage/discard, the active tab's file may have moved between
	// staged ⇄ unstaged or vanished entirely. Migrate it so the diff view stays
	// in sync instead of going blank.
	async function migrateActiveTabAfterStatusChange(filePath: string) {
		const tab = openTabs.find(t => t.filePath === filePath && t.id === activeTabId);
		if (!tab) return;
		if (tab.section === 'commit') return;

		const stagedFile = gitStatus.staged.find(f => f.path === filePath);
		const unstagedFile = gitStatus.unstaged.find(f => f.path === filePath);
		const untrackedFile = gitStatus.untracked.find(f => f.path === filePath);
		const conflictedFile = gitStatus.conflicted.find(f => f.path === filePath);

		if (!stagedFile && !unstagedFile && !untrackedFile && !conflictedFile) {
			openTabs = openTabs.filter(t => t.id !== tab.id);
			if (activeTabId === tab.id) {
				activeTabId = openTabs.length > 0 ? openTabs[openTabs.length - 1].id : null;
				if (!activeTabId && !isTwoColumnMode) viewMode = 'list';
			}
			return;
		}

		// Refresh in place: this runs on every file/git change event, so tearing the
		// tab down would make the open diff flicker on unrelated edits.
		const scrollTop = tab.scrollTop ?? 0;
		if (stagedFile) {
			await viewDiff(stagedFile, 'staged', scrollTop, true);
		} else if (unstagedFile) {
			await viewDiff(unstagedFile, 'unstaged', scrollTop, true);
		} else if (untrackedFile) {
			await viewDiff(untrackedFile, 'unstaged', scrollTop, true);
		} else if (conflictedFile) {
			await viewDiff(conflictedFile, 'conflicted', scrollTop, true);
		}
	}

	// Re-open the diff tab that was open before a refresh/switch, now that git
	// status is loaded. Only handles Changes-section tabs (staged/unstaged/
	// untracked/conflicted); commit-file tabs re-open from viewCommitDiff. The
	// tab is only restored while its section's view is the active one.
	function reopenPendingChangesDiff() {
		const pend = pendingActiveDiff;
		if (!pend || pend.section === 'commit') return;
		if (activeView !== 'changes') return;
		pendingActiveDiff = null;

		const path = pend.filePath;
		const top = pend.scrollTop ?? 0;
		const staged = gitStatus.staged.find(f => f.path === path);
		const unstaged = gitStatus.unstaged.find(f => f.path === path);
		const untracked = gitStatus.untracked.find(f => f.path === path);
		const conflicted = gitStatus.conflicted.find(f => f.path === path);

		// Prefer the persisted section if the file is still there; otherwise fall
		// back to wherever it currently lives, so a staged⇄unstaged move (or a new
		// untracked→tracked transition) since the last session still restores the
		// tab with a diff that matches the current git state. If the file is no
		// longer changed at all (committed/discarded), there is nothing to restore.
		if (pend.section === 'staged' && staged) return void viewDiff(staged, 'staged', top);
		if (pend.section === 'conflicted' && conflicted) return void viewDiff(conflicted, 'conflicted', top);
		if (staged) return void viewDiff(staged, 'staged', top);
		if (unstaged) return void viewDiff(unstaged, 'unstaged', top);
		if (untracked) return void viewDiff(untracked, 'unstaged', top);
		if (conflicted) return void viewDiff(conflicted, 'conflicted', top);
	}

	// ============================
	// Diff
	// ============================

	// Detect binary files by extension (for fallback when git diff returns empty)
	function isBinaryByExtension(filePath: string): boolean {
		const fileName = filePath.split(/[\\/]/).pop() || filePath;
		return isPreviewableFile(fileName) || isBinaryFile(fileName);
	}

	/**
	 * Open a file's diff in the Changes view.
	 *
	 * `silent` re-fetches the diff for the tab that is ALREADY open, leaving it on
	 * screen while the new content is fetched and swapping it in only if it
	 * actually differs. Background refreshes (a file-watch event, a git state
	 * change) use it; without it every refresh tore the tab down and rebuilt it as
	 * an empty spinner, so the editor visibly reloaded and lost its scroll
	 * position — several times a minute on a busy working tree.
	 */
	async function viewDiff(
		file: GitFileChange,
		section: string,
		restoreScrollTop = 0,
		silent = false
	) {
		if (!projectId) return;
		const requestProjectId = projectId;
		const tabId = `${section}:${file.path}`;
		const fileName = file.path.split(/[\\/]/).pop() || file.path;
		const status = section === 'staged' ? file.indexStatus : file.workingStatus;
		const existing = openTabs.find((t) => t.id === tabId);
		const keepInPlace = silent && existing !== undefined && !existing.isLoading;

		if (!keepInPlace) {
			// Changes view: always replace with single tab
			openTabs = [{
				id: tabId,
				filePath: file.path,
				fileName,
				section,
				diff: null,
				diffs: [],
				isLoading: true,
				status,
				scrollTop: restoreScrollTop
			}];
			activeTabId = tabId;
			if (!isTwoColumnMode) viewMode = 'diff';
		}

		try {
			let diffResult: GitFileDiff | null = null;

			if (section === 'conflicted') {
				// Conflicted files have no meaningful staged/unstaged diff. Read the
				// working tree (which still contains <<<<<<< markers) and render it
				// as a single-side preview so the user can at least see the markers.
				const isBinary = isBinaryByExtension(file.path);
				if (isBinary) {
					diffResult = {
						oldPath: file.path,
						newPath: file.path,
						status: status || 'U',
						hunks: [],
						isBinary: true
					};
				} else {
					try {
						const basePath = projectState.currentProject?.path || '';
						const separator = basePath.includes('\\') ? '\\' : '/';
						const fullPath = `${basePath}${separator}${file.path}`;
						const fileData = await ws.http('files:read-file', { file_path: fullPath });
						if (fileData.isBinary) {
							diffResult = {
								oldPath: file.path,
								newPath: file.path,
								status: status || 'U',
								hunks: [],
								isBinary: true
							};
						} else {
							const lines = (fileData.content || '').split('\n');
							diffResult = {
								oldPath: file.path,
								newPath: file.path,
								status: status || 'U',
								hunks: [{
									oldStart: 0,
									oldLines: 0,
									newStart: 1,
									newLines: lines.length,
									header: `@@ -0,0 +1,${lines.length} @@`,
									lines: lines.map((line, i) => ({
										type: 'add' as const,
										content: line,
										newLineNumber: i + 1
									}))
								}],
								isBinary: false
							};
						}
					} catch (readErr) {
						// A conflict can exist with no working-tree file at all — both
						// sides deleted the path, or one side did and the other edited it.
						// An empty diff tab explains none of that, so hand the user to
						// the resolver, which knows how to describe and resolve it.
						debug.error('git', 'Failed to read conflicted file:', readErr);
						closeTab(tabId);
						openConflictResolver(file.path);
						return;
					}
				}
			} else if (status === '?') {
				// Untracked files have no git diff — read file content to build a synthetic diff
				const isBinary = isBinaryByExtension(file.path);
				if (isBinary) {
					diffResult = {
						oldPath: file.path,
						newPath: file.path,
						status: '?',
						hunks: [],
						isBinary: true
					};
				} else {
					const basePath = projectState.currentProject?.path || '';
					const separator = basePath.includes('\\') ? '\\' : '/';
					const fullPath = `${basePath}${separator}${file.path}`;
					const fileData = await ws.http('files:read-file', { file_path: fullPath });

					if (fileData.isBinary) {
						// Backend detected binary content — show preview instead of diff
						diffResult = {
							oldPath: file.path,
							newPath: file.path,
							status: '?',
							hunks: [],
							isBinary: true
						};
					} else {
						const lines = (fileData.content || '').split('\n');
						diffResult = {
							oldPath: file.path,
							newPath: file.path,
							status: '?',
							hunks: [{
								oldStart: 0,
								oldLines: 0,
								newStart: 1,
								newLines: lines.length,
								header: `@@ -0,0 +1,${lines.length} @@`,
								lines: lines.map((line, i) => ({
									type: 'add' as const,
									content: line,
									newLineNumber: i + 1
								}))
							}],
							isBinary: false
						};
					}
				}
			} else {
				const action = section === 'staged' ? 'git:diff-staged' : 'git:diff-unstaged';
				let diffs = await ws.http(action, { projectId, filePath: file.path });
				// A project switch / refresh can momentarily return an empty diff while
				// the backend settles right after the WS room change. Retry once before
				// falling back to an empty diff (which would render as a blank editor).
				if (diffs.length === 0) {
					await new Promise((r) => setTimeout(r, 150));
					diffs = await ws.http(action, { projectId, filePath: file.path });
				}
				diffResult = diffs.length > 0 ? diffs[0] : null;

				if (!diffResult) {
					diffResult = {
						oldPath: file.path,
						newPath: file.path,
						status: status || '?',
						hunks: [],
						isBinary: isBinaryByExtension(file.path)
					};
				} else if (status) {
					// Override diff parser status with authoritative status from git status
					// parseDiff defaults to 'M', but the real status (A, D, R, etc.) comes from git status
					diffResult = { ...diffResult, status };
				}
			}

			if (requestProjectId !== projectId) return;

			// An unchanged diff must not be reassigned: DiffViewer re-renders (and
			// resets its scroll) on identity change, so a silent refresh that found
			// nothing new has to be a genuine no-op.
			if (keepInPlace && sameDiff(existing?.diff ?? null, diffResult)) return;

			openTabs = openTabs.map(t =>
				t.id === tabId ? { ...t, diff: diffResult, status, isLoading: false } : t
			);
		} catch (err) {
			debug.error('git', 'Failed to load diff:', err);
			if (requestProjectId !== projectId) return;
			// A failed background refresh keeps whatever is on screen rather than
			// blanking a diff the user is reading.
			if (keepInPlace) return;
			openTabs = openTabs.map(t =>
				t.id === tabId ? { ...t, diff: null, isLoading: false } : t
			);
		}
		// Remember the open diff tab per-project (server-persisted).
		markGitUiDirty();
	}

	/** Structural equality for two diffs, used to skip no-op editor updates. */
	function sameDiff(a: GitFileDiff | null, b: GitFileDiff | null): boolean {
		if (a === b) return true;
		if (!a || !b) return false;
		return JSON.stringify(a) === JSON.stringify(b);
	}

	async function viewCommitDiff(hash: string, repoPath?: string) {
		if (!projectId) return;
		const sourceCommits = repoPath
			? (nestedCommits[branchInfo?.nested?.find(n => n.path === repoPath)?.relPath || ''] || [])
			: commits;
		const commit = sourceCommits.find(c => c.hash === hash);
		if (!commit) return;

		// Show the commit-detail file list in the left panel — diff tabs only
		// open when the user picks a specific file from that list.
		selectedCommit = {
			hash,
			hashShort: commit.hashShort,
			message: commit.message,
			author: commit.author,
			body: '',
			files: [],
			isLoading: true,
			repoPath
		};
		// Remember the open commit detail per-project (server-persisted).
		markGitUiDirty();

		try {
			const res = await ws.http('git:diff-commit', { projectId, commitHash: hash, repoPath });
			if (selectedCommit?.hash !== hash) return;
			selectedCommit = { ...selectedCommit, files: res.files, body: res.body, isLoading: false };

			// Re-open a previously-open commit-file diff tab for this project, now
			// that the commit's file list is available (lazy restore).
			const pend = pendingActiveDiff;
			if (pend && pend.section === 'commit' && pend.commitHash === hash) {
				pendingActiveDiff = null;
				const target = res.files.find(d => (d.newPath || d.oldPath) === pend.filePath);
				if (target) viewCommitFileDiff(target, pend.scrollTop ?? 0);
			}
		} catch (err) {
			debug.error('git', 'Failed to load commit diff:', err);
			if (selectedCommit?.hash === hash) {
				selectedCommit = { ...selectedCommit, isLoading: false };
			}
		}
	}

	function viewCommitFileDiff(file: GitFileDiff, restoreScrollTop = 0, commitHashOverride?: string) {
		const hash = commitHashOverride ?? selectedCommit?.hash;
		if (!hash) return;
		const path = file.newPath || file.oldPath;
		if (!path) return;
		const fileName = path.split(/[\\/]/).pop() || path;
		const tabId = `commit:${hash}:${path}`;

		openTabs = [{
			id: tabId,
			filePath: path,
			fileName,
			section: 'commit',
			diff: file,
			diffs: [],
			isLoading: false,
			commitHash: hash,
			status: file.status
		}];
		activeTabId = tabId;
		if (!isTwoColumnMode) viewMode = 'diff';
		// Remember the open commit-file diff tab per-project (server-persisted).
		markGitUiDirty();
	}

	function backToCommitList() {
		selectedCommit = null;
		markGitUiDirty();
	}

	// ============================
	// Branch Operations
	// ============================

	async function switchBranch(name: string) {
		await runGitOp(watchScope, 'isBranching', async () => {
			try {
				await ws.http('git:switch-branch', { projectId, name });
				await loadAll();
				await refreshLogIfVisible();
			} catch (err) {
				debug.error('git', 'Failed to switch branch:', err);
				showError('Could not switch branch', err instanceof Error ? err.message : undefined);
			}
		});
	}

	function checkoutCommit(hash: string, repoPath?: string) {
		const sourceCommits = repoPath
			? (nestedCommits[branchInfo?.nested?.find(n => n.path === repoPath)?.relPath || ''] || [])
			: commits;
		const commit = sourceCommits.find(item => item.hash === hash);
		const shortHash = commit?.hashShort ?? hash.slice(0, 7);
		requestConfirm({
			title: 'Checkout Commit',
			message: `Checkout commit ${shortHash}? This will detach HEAD. Create or switch to a branch before committing new work.`,
			type: 'warning',
			confirmText: 'Checkout',
			onConfirm: async () => {
				await runGitOp(watchScope, 'isBranching', async () => {
					try {
						await ws.http('git:checkout-commit', { projectId, commitHash: hash, repoPath });
						selectedCommit = null;
						openTabs = [];
						activeTabId = null;
						await loadAll();
						await refreshAllLogs();
						showSuccess('Commit checked out', `Checked out ${shortHash}. HEAD is now detached.`);
					} catch (err) {
						debug.error('git', 'Failed to checkout commit:', err);
						showError('Could not check out', err instanceof Error ? err.message : undefined);
					}
				}, repoPath);
			}
		});
	}

	function getPreferredRemoteUrl(): string | null {
		if (remotes.length === 0) return null;
		return remotes.find(remote => remote.name === selectedRemote)?.fetchUrl
			|| remotes.find(remote => remote.name === selectedRemote)?.pushUrl
			|| remotes[0]?.fetchUrl
			|| remotes[0]?.pushUrl
			|| null;
	}

	function buildRemoteCommitUrl(hash: string, repoPath?: string): string | null {
		if (repoPath) return null;
		const remoteUrl = getPreferredRemoteUrl();
		if (!remoteUrl) return null;

		let normalized = remoteUrl.trim();

		if (normalized.startsWith('git@')) {
			normalized = normalized.replace(/^git@([^:]+):/, 'https://$1/');
		} else if (normalized.startsWith('ssh://git@')) {
			normalized = normalized.replace(/^ssh:\/\/git@/, 'https://');
		} else if (normalized.startsWith('ssh://')) {
			normalized = normalized.replace(/^ssh:\/\//, 'https://');
		}

		normalized = normalized.replace(/\.git$/, '').replace(/\/+$/, '');

		try {
			const url = new URL(normalized);
			const basePath = url.pathname.replace(/\/+$/, '');
			const commitSegment = url.hostname.includes('bitbucket') ? 'commits' : 'commit';
			return `${url.protocol}//${url.host}${basePath}/${commitSegment}/${hash}`;
		} catch {
			return null;
		}
	}

	async function handleCreateBranchFromForm() {
		if (!projectId || !newBranchName.trim()) return;
		const success = await createBranch(newBranchName.trim());
		if (success) { newBranchName = ''; showCreateBranchForm = false; }
	}

	async function checkoutRemoteBranch(remoteBranch: string, repoPath?: string) {
		const parts = remoteBranch.split('/');
		const localName = parts.slice(1).join('/');
		if (repoPath) {
			await runGitOp(watchScope, 'isBranching', async () => {
				try {
					await ws.http('git:create-branch', { projectId, name: localName, startPoint: remoteBranch, repoPath });
					showSuccess('Branch created', `Checked out "${localName}" from ${remoteBranch}.`);
					await loadBranches();
				} catch (err) {
					debug.error('git', 'Failed to checkout remote branch:', err);
					showError('Could not check out', err instanceof Error ? err.message : undefined);
				}
			}, repoPath);
		} else {
			await switchBranch(localName);
		}
	}

	/**
	 * Split an upstream like `origin/main` into its remote and branch halves.
	 *
	 * Matching against the configured remotes first matters: a remote name may
	 * itself contain a slash, and `branch.<name>.remote` can hold a bare URL
	 * (what `gh pr checkout` writes for a fork PR), where splitting on the first
	 * `/` yields "https:".
	 */
	function splitUpstream(upstream: string): { remote: string; branch: string } {
		const matched = remotes
			.filter(remote => upstream.startsWith(remote.name + '/'))
			.sort((a, b) => b.name.length - a.name.length)[0];
		if (matched) {
			return { remote: matched.name, branch: upstream.slice(matched.name.length + 1) };
		}
		// A URL upstream. Its branch half can itself contain slashes, so cutting at
		// the last one labelled `.../clopen.git/dev` the remote and
		// `trello-task-client` the branch — match the configured remote URLs first,
		// then the `.git/` boundary, and only then fall back to that cut.
		const url = remotes
			.flatMap(remote => [remote.pushUrl, remote.fetchUrl])
			.filter(candidate => candidate && upstream.startsWith(candidate + '/'))
			.sort((a, b) => b.length - a.length)[0];
		if (url) return { remote: url, branch: upstream.slice(url.length + 1) };
		const gitSuffix = upstream.indexOf('.git/');
		if (gitSuffix > 0) {
			return { remote: upstream.slice(0, gitSuffix + 4), branch: upstream.slice(gitSuffix + 5) };
		}
		const cut = upstream.lastIndexOf('/');
		if (cut <= 0) return { remote: '', branch: upstream };
		return { remote: upstream.slice(0, cut), branch: upstream.slice(cut + 1) };
	}

	/** Compact label for a remote that may be a full URL. */
	function shortRemoteLabel(remote: string): string {
		if (!/:\/\/|@/.test(remote)) return remote;
		// git@github.com:owner/repo.git or https://github.com/owner/repo.git
		const withoutSuffix = remote.replace(/\.git$/, '');
		const parts = withoutSuffix.split(/[/:]/).filter(Boolean);
		const owner = parts.length >= 2 ? parts[parts.length - 2] : '';
		const repo = parts[parts.length - 1] ?? remote;
		return owner ? `${owner}/${repo}` : repo;
	}

	function getBranchRemote(branch: GitBranch): string | null {
		if (!branch.upstream) return null;
		return splitUpstream(branch.upstream).remote || null;
	}

	/**
	 * What a branch row prints beside the name. The upstream is nearly always the
	 * same name on the same remote, and spelling it out in full left no room for
	 * the branch name itself — so the remote alone is enough whenever the two
	 * names agree, and the full upstream stays available as the row's tooltip.
	 */
	function getBranchUpstreamLabel(branch: GitBranch): string | null {
		if (!branch.upstream) return null;
		const { remote, branch: remoteBranch } = splitUpstream(branch.upstream);
		if (!remote) return remoteBranch;
		const remoteLabel = shortRemoteLabel(remote);
		return remoteBranch === branch.name ? remoteLabel : `${remoteLabel}/${remoteBranch}`;
	}

	const BRANCH_COMMIT_PAGE_SIZE = 8;

	function branchCommitStateKey(branchName: string, repoPath?: string): string {
		return repoPath ? `${repoPath}::${branchName}` : branchName;
	}

	/**
	 * `resetLimit` re-reads that many commits in one call instead of a single
	 * page — used when refreshing a branch the user had already paged through,
	 * so the refresh restores the list at its current length.
	 */
	async function loadBranchCommits(branchName: string, reset = false, repoPath?: string, resetLimit?: number) {
		if (!projectId) return;
		const key = branchCommitStateKey(branchName, repoPath);
		const current = branchCommitState[key] ?? { commits: [], isLoading: false, hasMore: true, skip: 0 };
		if (current.isLoading) return;
		const skip = reset ? 0 : current.skip;
		const limit = reset && resetLimit ? resetLimit : BRANCH_COMMIT_PAGE_SIZE;
		branchCommitState = { ...branchCommitState, [key]: { ...current, isLoading: true } };
		try {
			const result = await ws.http('git:log', { projectId, branch: branchName, limit, skip, repoPath });
			branchCommitState = { ...branchCommitState, [key]: { commits: reset ? result.commits : [...current.commits, ...result.commits], isLoading: false, hasMore: result.hasMore, skip: skip + result.commits.length } };
		} catch { branchCommitState = { ...branchCommitState, [key]: { ...current, isLoading: false } }; }
	}

	function toggleBranchExpanded(branchName: string, repoPath?: string) {
		const key = branchCommitStateKey(branchName, repoPath);
		const next = new Set(expandedBranches);
		if (next.has(key)) { next.delete(key); expandedBranches = next; branchCommitState = { ...branchCommitState, [key]: { commits: [], isLoading: false, hasMore: true, skip: 0 } }; return; }
		next.add(key); expandedBranches = next;
		if (!branchCommitState[key]?.commits.length) { void loadBranchCommits(branchName, true, repoPath); }
	}

	async function loadBranchCommitFiles(hash: string, repoPath?: string) {
		if (!projectId) return;
		const current = branchCommitFileState[hash] ?? { files: [], isLoading: false };
		if (current.isLoading) return;
		branchCommitFileState = { ...branchCommitFileState, [hash]: { ...current, isLoading: true } };
		try {
			const { files } = await ws.http('git:diff-commit', { projectId, commitHash: hash, repoPath });
			branchCommitFileState = { ...branchCommitFileState, [hash]: { files, isLoading: false } };
		} catch { branchCommitFileState = { ...branchCommitFileState, [hash]: { ...current, isLoading: false } }; }
	}

	function toggleBranchCommitExpanded(hash: string, repoPath?: string) {
		const next = new Set(expandedBranchCommits);
		if (next.has(hash)) { next.delete(hash); expandedBranchCommits = next; return; }
		next.add(hash); expandedBranchCommits = next;
		if (!branchCommitFileState[hash]?.files.length) { void loadBranchCommitFiles(hash, repoPath); }
	}

	async function loadContributors() {
		if (!projectId || isContributorsLoading) return;
		isContributorsLoading = true;
		try {
			const data = await ws.http('git:list-contributors', { projectId });
			contributorTotal = data.total;
			contributors = data.contributors;

			// Load contributors for nested subrepos
			if (branchInfo?.nested) {
				for (const nested of branchInfo.nested) {
					nestedIsContributorsLoading = { ...nestedIsContributorsLoading, [nested.relPath]: true };
					try {
						const nestedData = await ws.http('git:list-contributors', { projectId, repoPath: nested.path });
						nestedContributorTotal = { ...nestedContributorTotal, [nested.relPath]: nestedData.total };
						nestedContributors = { ...nestedContributors, [nested.relPath]: nestedData.contributors };
					} catch {
						// Skip loading contributors for failed nested repos
					} finally {
						nestedIsContributorsLoading = { ...nestedIsContributorsLoading, [nested.relPath]: false };
					}
				}
			}
			reloadExpandedContributorCommits();
		} catch { /* ignore */ }
		finally { isContributorsLoading = false; }
	}

	async function createBranch(name: string, repoPath?: string): Promise<boolean> {
		// `runGitOp` reports whether it ran, not what the action returned, so the
		// outcome callers branch on is captured here. A skipped run reads as
		// failure, which is the honest answer: no branch was created.
		let created = false;
		await runGitOp(watchScope, 'isBranching', async () => {
			try {
				await ws.http('git:create-branch', { projectId, name, repoPath });
				showSuccess('Branch created', `Switched to "${name}".`);
				await loadAll();
				created = true;
			} catch (err) {
				debug.error('git', 'Failed to create branch:', err);
				showError('Could not create the branch', err instanceof Error ? err.message : undefined);
			}
		}, repoPath);
		return created;
	}

	function getDefaultRemote(repoPath?: string): string {
		if (repoPath) {
			const nested = branchInfo?.nested?.find(n => n.path === repoPath);
			if (nested) return getNestedSelectedRemote(nested);
		}
		return selectedRemote;
	}

	async function renameBranch(oldName: string, repoPath?: string) {
		if (!projectId) return;
		requestConfirm({
			title: 'Rename Branch',
			message: `Rename "${oldName}" to:`,
			confirmText: 'Rename',
			inputValue: oldName,
			inputPlaceholder: 'New branch name',
			onConfirm: async (newName) => {
				if (!newName || newName === oldName) return;
				await runGitOp(watchScope, 'isBranching', async () => {
				try {
					await ws.http('git:rename-branch', { projectId, oldName, newName, repoPath });
					const pushed = repoPath
						? branchInfo?.nested?.find(n => n.path === repoPath)?.info
							? pushedBranchNamesFromInfo(branchInfo.nested.find(n => n.path === repoPath)!.info)
							: new Set<string>()
						: pushedBranchNames;
					if (pushed.has(oldName)) {
						const remote = getDefaultRemote(repoPath);
						await ws.http('git:push', { projectId, branch: newName, remote, repoPath });
						await ws.http('git:delete-remote-branch', { projectId, remote, branch: oldName, repoPath });
						showSuccess('Branch renamed', `"${oldName}" → "${newName}". Remote updated.`);
					} else {
						showSuccess('Branch renamed', `"${oldName}" → "${newName}".`);
					}
					await loadAll();
				} catch (err) {
					debug.error('git', 'Failed to rename branch:', err);
					showError('Could not rename the branch', err instanceof Error ? err.message : undefined);
				}
				}, repoPath);
			}
		});
	}

	async function deleteBranch(name: string) {
		requestConfirm({
			title: 'Delete Branch',
			message: `Delete branch "${name}"?`,
			type: 'error',
			confirmText: 'Delete',
			onConfirm: async () => {
				await runGitOp(watchScope, 'isBranching', async () => {
					try {
						await ws.http('git:delete-branch', { projectId, name });
						await loadBranches();
					} catch (err) {
						debug.error('git', 'Failed to delete branch:', err);
						requestConfirm({
							title: 'Force Delete Branch',
							message: 'Branch is not fully merged. Force delete?',
							type: 'error',
							confirmText: 'Force Delete',
							// Its own guard: this dialog is answered long after the
							// first attempt released the flag.
							onConfirm: async () => {
								await runGitOp(watchScope, 'isBranching', async () => {
									try {
										await ws.http('git:delete-branch', { projectId, name, force: true });
										await Promise.all([loadBranches(), loadRemotes()]);
									} catch (forceErr) {
										showError('Could not delete the branch', forceErr instanceof Error ? forceErr.message : undefined);
									}
								});
							}
						});
					}
				});
			}
		});
	}

	function deleteBranchesWithUpstream(names: string[], repoPath?: string) {
		const selectedNames = new Set(names);
		const branches = infoFor(repoPath)?.local.filter(branch => selectedNames.has(branch.name) && !branch.isCurrent) ?? [];
		if (branches.length === 0) return;

		branchDeleteRepoPath = repoPath;
		branchDeleteItems = branches.map(branch => {
			const upstream = branch.upstream && !branch.upstream.startsWith('./') ? branch.upstream : null;
			return { name: branch.name, upstream, deleteUpstream: Boolean(upstream) };
		});
		branchDeleteModalOpen = true;
	}

	function closeBranchDeleteModal() {
		branchDeleteModalOpen = false;
		branchDeleteRepoPath = undefined;
		branchDeleteItems = [];
	}

	function confirmBranchDeleteModal() {
		if (!projectId || branchDeleteItems.length === 0) return;
		const branches = branchDeleteItems.map(({ name, deleteUpstream }) => ({ name, deleteUpstream }));
		const repoPath = branchDeleteRepoPath;
		if (repoPath) {
			const nested = branchInfo?.nested?.find(item => item.path === repoPath);
			if (nested) cancelNestedBranchSelection(nested.relPath);
		} else {
			cancelBranchSelection();
		}
		closeBranchDeleteModal();
		void runDeleteBranchesWithUpstream(branches, repoPath);
	}

	async function runDeleteBranchesWithUpstream(
		branches: { name: string; deleteUpstream: boolean }[],
		repoPath?: string,
		force = false
	) {
		if (!projectId || branches.length === 0) return;
		const pid = projectId;
		await runGitOp(watchScope, 'isBranching', async () => {
			try {
				const { results } = await ws.http('git:delete-branches-with-upstream', {
					projectId: pid,
					branches,
					force,
					repoPath
				});
				await loadBranches();

				const localDeleted = results.filter(result => result.localDeleted);
				const remoteDeleted = results.filter(result => result.remoteDeleted);
				const localFailures = results.filter(result => !result.localDeleted);
				const remoteFailures = results.filter(result => result.localDeleted && result.upstream && !result.remoteDeleted);

				if (localDeleted.length > 0) {
					const remoteSummary = remoteDeleted.length > 0
						? ` and ${remoteDeleted.length} upstream branch${remoteDeleted.length === 1 ? '' : 'es'}`
						: '';
					showInfo('Branches Deleted', `Deleted ${localDeleted.length} local branch${localDeleted.length === 1 ? '' : 'es'}${remoteSummary}.`);
				}
				if (remoteFailures.length > 0) {
					showError(
						'Upstream Branches Kept',
						remoteFailures.map(result => `${result.upstream!.remote}/${result.upstream!.branch}: ${result.error ?? 'Remote deletion failed'}`).join('\n')
					);
				}
				if (localFailures.length > 0) {
					const failureList = localFailures.slice(0, 15).map(result => `• ${result.name}`).join('\n');
					const more = localFailures.length > 15 ? `\n…and ${localFailures.length - 15} more` : '';
					const failedNames = new Set(localFailures.map(result => result.name));
					const failedBranches = branches.filter(branch => failedNames.has(branch.name));
					if (force) {
						showError(
							'Branches Kept',
							localFailures.map(result => `${result.name}: ${result.error ?? 'Local deletion failed'}`).join('\n')
						);
					} else {
						requestConfirm({
							title: 'Force Delete Branches',
							message: `Some local branches could not be deleted safely. Force delete them? Checked upstreams will also be deleted. Their commits may only remain in the reflog.\n${failureList}${more}`,
							type: 'error',
							confirmText: 'Force Delete',
							onConfirm: () => void runDeleteBranchesWithUpstream(failedBranches, repoPath, true)
						});
					}
				}
			} catch (err) {
				debug.error('git', 'Failed to delete branches with upstreams:', err);
				showError('Delete Branches Failed', err instanceof Error ? err.message : 'Unknown error');
			}
		}, repoPath, branches.length === 1 ? branches[0].name : `${branches.length} branches`);
	}

	function confirmDeleteRemoteBranches(branches: { remote: string; branch: string }[], repoPath?: string) {
		if (branches.length === 0) return;
		const lines = branches.slice(0, 15).map(target => `• ${target.remote}/${target.branch}`);
		if (branches.length > 15) lines.push(`…and ${branches.length - 15} more`);
		requestConfirm({
			title: branches.length === 1 ? 'Delete Remote Branch' : `Delete ${branches.length} Remote Branches`,
			message: `Delete selected remote branches? This cannot be undone.\n${lines.join('\n')}`,
			type: 'error',
			confirmText: branches.length === 1 ? 'Delete Branch' : 'Delete Branches',
			onConfirm: () => {
				if (repoPath) {
					const nested = branchInfo?.nested?.find(item => item.path === repoPath);
					if (nested) cancelNestedBranchSelection(nested.relPath);
				} else {
					cancelBranchSelection();
				}
				void runDeleteRemoteBranches(branches, repoPath);
			}
		});
	}

	async function runDeleteRemoteBranches(branches: { remote: string; branch: string }[], repoPath?: string) {
		if (!projectId || branches.length === 0) return;
		const pid = projectId;
		await runGitOp(watchScope, 'isBranching', async () => {
			try {
				const { results } = await ws.http('git:delete-remote-branches', { projectId: pid, branches, repoPath });
				await loadBranches();
				const deleted = results.filter(result => result.deleted);
				const failed = results.filter(result => !result.deleted);
				if (deleted.length > 0) {
					showInfo('Remote Branches Deleted', `Deleted ${deleted.length} remote branch${deleted.length === 1 ? '' : 'es'}.`);
				}
				if (failed.length > 0) {
					showError(
						'Some Remote Branches Were Kept',
						failed.map(result => `${result.remote}/${result.branch}: ${result.error ?? 'Remote deletion failed'}`).join('\n')
					);
				}
			} catch (err) {
				debug.error('git', 'Failed to delete remote branches:', err);
				showError('Delete Remote Branches Failed', err instanceof Error ? err.message : 'Unknown error');
			}
		}, repoPath, `${branches.length} remote branches`);
	}

	async function openMergeBranchModal(repoPath?: string, intent: 'merge' | 'rebase' = 'merge') {
		const isNested = Boolean(repoPath);
		if (isNested) {
			const nested = branchInfo?.nested?.find(n => n.path === repoPath);
			if (!nested) return;
			if (nested.info.operation || nested.info.detached) {
				showError(
					intent === 'rebase' ? 'Could not rebase' : 'Could not merge',
					nested.info.operation ? `A ${nested.info.operation} is in progress.` : 'HEAD is detached.'
				);
				return;
			}
			const latestMergeableBranches = nested.info.local.filter(branch => !branch.isCurrent) ?? [];
			if (latestMergeableBranches.length === 0) {
				showError('No other branches', 'No other local branches are available.');
				return;
			}
			mergeRepoPath = repoPath ?? null;
			mergeBranchName = latestMergeableBranches.find(branch => branch.name === mergeBranchName)?.name
				?? latestMergeableBranches[0]?.name
				?? '';
		} else {
			if (blockedWhileBusy(intent)) return;
			const latestBranchInfo = await loadBranches();
			const latestMergeableBranches = latestBranchInfo?.local.filter(branch => !branch.isCurrent) ?? [];
			if (latestMergeableBranches.length === 0) {
				showError('No other branches', 'No other local branches are available.');
				return;
			}
			mergeRepoPath = null;
			mergeBranchName = latestMergeableBranches.find(branch => branch.name === mergeBranchName)?.name
				?? latestMergeableBranches[0]?.name
				?? '';
		}
		mergeIntent = intent;
		mergeMode = 'default';
		showMergeBranchModal = true;
	}

	function closeMergeBranchModal() {
		showMergeBranchModal = false;
		mergeMode = 'default';
		mergeIntent = 'merge';
		mergeRepoPath = null;
	}

	async function runMergeBranch(
		name: string,
		mode: 'default' | 'no-ff' | 'squash' = 'default',
		repoPath?: string
	) {
		if (!projectId || !name) return;
		const activeRepoPath = repoPath ?? mergeRepoPath ?? undefined;
		if (blockedFor('merge', activeRepoPath)) return;

		await runMore(async () => {
			try {
				const result = await ws.http('git:merge-branch', {
					projectId,
					branchName: name,
					noFastForward: mode === 'no-ff',
					squash: mode === 'squash',
					...(activeRepoPath && { repoPath: activeRepoPath })
				});
				showMergeBranchModal = false;

				if (!result.success) {
					await loadAll();
					if (gitStatus.conflicted.length > 0) {
						await loadConflicts();
						showConflictResolver = true;
					} else {
						showError('Could not merge', result.message);
					}
				} else {
					await loadAll();
					const targetBranch = repoPath
						? branchInfo?.nested?.find(n => n.path === repoPath)?.info.current ?? 'current branch'
						: mergeTargetBranch;
					showSuccess(
						'Merged',
						mode === 'squash'
							? `Squashed "${name}" into "${targetBranch}" — the changes are staged and still need a commit.`
							: `Merged "${name}" into "${targetBranch}"${mode === 'no-ff' ? ' with --no-ff' : ''}.`
					);
				}
			} catch (err) {
				debug.error('git', 'Failed to merge branch:', err);
				showError('Could not merge', err instanceof Error ? err.message : undefined);
			}
		}, activeRepoPath);
	}

	function mergeBranch(name: string) {
		if (blockedWhileBusy('merge')) return;
		requestConfirm({
			title: 'Merge Branch',
			message: `Merge "${name}" into "${branchInfo?.current}"?`,
			type: 'info',
			confirmText: 'Merge',
			onConfirm: () => void runMergeBranch(name, 'default')
		});
	}

	function mergeNestedBranch(name: string, repoPath: string) {
		const nested = branchInfo?.nested?.find(n => n.path === repoPath);
		if (!nested) return;
		// The sub-repo's own state decides, not the outer repo's.
		if (blockedFor('merge', repoPath)) return;
		requestConfirm({
			title: 'Merge Branch',
			message: `Merge "${name}" into "${nested.info.current}"?`,
			type: 'info',
			confirmText: 'Merge',
			onConfirm: () => void runMergeBranch(name, 'default', repoPath)
		});
	}

	/**
	 * Rebase the current branch onto another local branch. `--autostash` is on by
	 * default server-side: git otherwise refuses to start on a dirty tree, which
	 * from the panel reads as the button doing nothing.
	 */
	async function runRebaseOnto(name: string, repoPath?: string) {
		if (!projectId || !name) return;
		const activeRepoPath = repoPath ?? mergeRepoPath ?? undefined;
		if (blockedFor('rebase', activeRepoPath)) return;

		await runMore(async () => {
			try {
				const result = await ws.http('git:rebase', {
					projectId,
					upstream: name,
					...(activeRepoPath && { repoPath: activeRepoPath })
				});
				showMergeBranchModal = false;
				await loadAll();

				if (result.hasConflicts) {
					await loadConflicts();
					conflictInitialPath = conflictFiles[0]?.path ?? null;
					showConflictResolver = true;
				} else if (result.success) {
					showSuccess('Rebased', `Rebased onto "${name}".`);
				} else {
					showError('Could not rebase', result.message);
				}
			} catch (err) {
				debug.error('git', 'Failed to rebase:', err);
				showError('Could not rebase', err instanceof Error ? err.message : undefined);
			}
		}, activeRepoPath);
	}

	/** Rebase the current branch onto a branch picked from its row. */
	function rebaseOntoBranch(name: string, current: string | undefined, repoPath?: string) {
		if (blockedFor('rebase', repoPath)) return;
		requestConfirm({
			title: 'Rebase Branch',
			message: `Rebase "${current ?? 'the current branch'}" onto "${name}"? Its commits are replayed on top of "${name}".`,
			type: 'warning',
			confirmText: 'Rebase',
			onConfirm: () => void runRebaseOnto(name, repoPath)
		});
	}

	/** Leave a detached HEAD (or just go back one checkout). */
	async function returnToPreviousBranch(repoPath?: string) {
		if (!projectId) return;
		await runMore(async () => {
			try {
				await ws.http('git:return-to-branch', { projectId, ...(repoPath && { repoPath }) });
				await loadAll();
				showSuccess('Branch restored', 'Returned to the previous branch.');
			} catch (err) {
				showError(
					'Could not go back',
					err instanceof Error ? err.message : 'No previous branch was recorded.'
				);
			}
		}, repoPath);
	}

	// ============================
	// Remote Operations
	// ============================

	const isFetching = $derived(ops.isFetching);
	const isPulling = $derived(ops.isPulling);
	const isPushing = $derived(ops.isPushing);
	const isMoreBusy = $derived(ops.isMoreBusy);

	/** Branch info of a repo: the workspace's own, or a nested one by path. */
	function infoFor(repoPath?: string): GitBranchInfo | null | undefined {
		return repoPath ? branchInfo?.nested?.find(n => n.path === repoPath)?.info : branchInfo;
	}

	/** The remote an action targets: the repo's selected one — nested repos keep their own. */
	function remoteFor(repoPath?: string): string {
		if (!repoPath) return selectedRemote;
		const nested = branchInfo?.nested?.find(n => n.path === repoPath);
		return nested ? getNestedSelectedRemote(nested) : 'origin';
	}

	/**
	 * Why branch-targeted actions cannot run in a repo — an operation in progress
	 * or a detached HEAD — or '' when they can. Per repo: a sub-repo can be
	 * mid-rebase while the outer tree is clean, and the other way round.
	 */
	function repoBusyReasonFor(repoPath?: string): string {
		if (!repoPath) return repoBusyReason;
		const info = infoFor(repoPath);
		if (info?.operation) return `A ${info.operation} is in progress — use Continue or Abort in the banner above.`;
		if (info?.detached) return 'HEAD is detached (no branch checked out).';
		return '';
	}

	function blockedFor(action: string, repoPath?: string): boolean {
		const reason = repoBusyReasonFor(repoPath);
		if (!reason) return false;
		showError(`Could not ${action}`, reason);
		return true;
	}

	/** Staged files belonging to a repo (the status list is project-wide). */
	function stagedCountFor(repoPath?: string): number {
		if (!repoPath) return mainStagedFiles.length;
		const nested = branchInfo?.nested?.find(n => n.path === repoPath);
		if (!nested) return 0;
		return nestedRepoFiles(nested.relPath, gitStatus.staged).length;
	}

	/** Whether the HEAD commit of a repo's current branch is already on its remote. */
	function headIsPushed(repoPath?: string): boolean {
		const info = infoFor(repoPath);
		if (!info?.current) return false;
		return pushedBranchNamesFromInfo(info).has(info.current) && (info.ahead ?? 0) === 0;
	}

	async function handleFetch(repoPath?: string, remote?: string) {
		const pid = projectId;
		const useRemote = remote ?? remoteFor(repoPath);
		await runGitOp(watchScope, 'isFetching', async () => {
			try {
				const info = infoFor(repoPath);
				const prevAhead = info?.ahead ?? 0;
				const prevBehind = info?.behind ?? 0;
				await ws.http('git:fetch', { projectId: pid, remote: useRemote, repoPath });
				await loadBranches();
				const updatedInfo = infoFor(repoPath);
				const newAhead = updatedInfo?.ahead ?? 0;
				const newBehind = updatedInfo?.behind ?? 0;
				const parts: string[] = [];
				if (newAhead > 0) parts.push(`${newAhead} ahead`);
				if (newBehind > 0) parts.push(`${newBehind} behind`);
				if (parts.length > 0) {
					showSuccess('Fetched', `Your branch is ${parts.join(', ')} ${useRemote}.`);
				} else if (prevBehind > 0 || prevAhead > 0) {
					showSuccess('Fetched', `In sync with ${useRemote}.`);
				} else {
					showSuccess('Fetched', `Already up to date with ${useRemote}.`);
				}
			} catch (err) {
				debug.error('git', 'Fetch failed:', err);
				showError('Could not fetch', err instanceof Error ? err.message : undefined);
			}
		}, repoPath, useRemote);
	}

	interface PullRequest {
		repoPath?: string;
		remote?: string;
		mode?: GitPullMode;
		autostash?: boolean;
		/** Push once the pull lands — the Sync action. */
		thenPush?: boolean;
	}

	/**
	 * Strategy chooser for a pull git refused because both sides have commits.
	 * Asked per occurrence instead of read from a setting: it is rare, the right
	 * answer depends on the branch, and the user's git config (`pull.rebase`,
	 * `pull.ff`) already decides it silently whenever it is set.
	 */
	let divergedPull = $state<(PullRequest & { branch: string; remoteLabel: string; ahead: number; behind: number }) | null>(null);

	/** Pull a repo's current branch. Resolves to whether HEAD ended up updated. */
	async function runPull(request: PullRequest = {}): Promise<boolean> {
		const { repoPath, mode = 'default', autostash = false } = request;
		if (blockedFor('pull', repoPath)) return false;
		const pid = projectId;
		const useRemote = request.remote ?? remoteFor(repoPath);
		const branch = infoFor(repoPath)?.current;
		let pulled = false;
		await runGitOp(watchScope, 'isPulling', async () => {
			try {
				const result = await ws.http('git:pull', {
					projectId: pid,
					remote: useRemote,
					branch,
					mode,
					autostash,
					repoPath
				});
				pulled = await handlePullResult(result, { ...request, remote: useRemote, branch: branch ?? '' });
			} catch (err) {
				debug.error('git', 'Pull failed:', err);
				showError('Could not pull', err instanceof Error ? err.message : undefined);
			}
		}, repoPath, branch);
		if (pulled && request.thenPush) await handlePush(repoPath, useRemote);
		return pulled;
	}

	async function handlePullResult(
		result: GitPullResult,
		request: PullRequest & { remote: string; branch: string }
	): Promise<boolean> {
		if (result.success) {
			await loadAll();
			await refreshLogIfVisible();
			// Counted from HEAD before and after: the old `behind` figure was read
			// before the pull's own fetch, so new commits were reported as none.
			const count = result.pulledCount ?? 0;
			showSuccess(
				'Pulled',
				count > 0
					? `Pulled ${count} commit${count > 1 ? 's' : ''} from ${request.remote}.`
					: `Already up to date with ${request.remote}.`
			);
			return true;
		}
		switch (result.reason) {
			case 'conflict':
				await loadAll();
				await loadConflicts();
				conflictInitialPath = conflictFiles[0]?.path ?? null;
				showConflictResolver = true;
				return false;
			case 'diverged':
				divergedPull = {
					...request,
					remoteLabel: request.remote,
					ahead: result.ahead ?? 0,
					behind: result.behind ?? 0
				};
				return false;
			case 'local-changes':
				requestConfirm({
					title: 'Local Changes In The Way',
					message: `"${request.branch}" has uncommitted changes that the pull would overwrite.\nStash them, pull, and put them back afterwards? If they clash with what arrives, the stash is kept so nothing is lost.`,
					type: 'warning',
					confirmText: 'Stash & Pull',
					onConfirm: () => void runPull({ ...request, autostash: true })
				});
				return false;
			default:
				showError('Could not pull', result.message || 'git refused the pull.');
				return false;
		}
	}

	function chooseDivergedStrategy(choice: 'merge' | 'rebase' | 'force') {
		const request = divergedPull;
		divergedPull = null;
		if (!request) return;
		if (choice === 'force') {
			void forcePull(request.repoPath);
			return;
		}
		void runPull({ ...request, mode: choice });
	}

	async function handlePull(repoPath?: string, remote?: string) {
		await runPull({ repoPath, remote });
	}

	async function handlePush(repoPath?: string, remote?: string) {
		if (blockedFor('push', repoPath)) return;
		const pid = projectId;
		const info = infoFor(repoPath);
		const branch = info?.current;
		const useRemote = remote ?? remoteFor(repoPath);
		await runGitOp(watchScope, 'isPushing', async () => {
			try {
				const prevAhead = infoFor(repoPath)?.ahead ?? 0;
				// `useUpstream` (the backend default) means a tracked branch goes where
				// git says it goes; `useRemote` is only the fallback for a branch that
				// tracks nothing. Reporting `useRemote` unconditionally would name the
				// wrong destination for every fork PR under review.
				const result = await ws.http('git:push', { projectId: pid, remote: useRemote, branch, repoPath });
				if (!result.success) {
					showError('Could not push', result.message);
					if (!repoPath) void offerForkIfRefused(result.message, pushTarget?.hasUpstream && !pushTarget.isUrl ? pushTarget.remote : useRemote);
				} else {
					await Promise.all([loadBranches(), loadPushTarget()]);
					const destination = repoPath
						? useRemote
						: pushTarget?.hasUpstream
							? describePushTarget(pushTarget)
							: useRemote;
					if (prevAhead > 0) {
						showSuccess('Pushed', `Pushed ${prevAhead} commit${prevAhead > 1 ? 's' : ''} to ${destination}.`);
					} else {
						showSuccess('Pushed', `Branch pushed to ${destination}.`);
					}
				}
			} catch (err) {
				debug.error('git', 'Push failed:', err);
				showError('Could not push', err instanceof Error ? err.message : undefined);
			}
		}, repoPath, branch);
	}

	// ============================
	// More Git Actions (push variants, undo, npm version, maintenance)
	// ============================

	/** The More menu's slice of `runGitOp`, kept as a name its callers already use. */
	async function runMore(fn: () => Promise<void>, repoPath?: string) {
		await runGitOp(watchScope, 'isMoreBusy', fn, repoPath);
	}

	async function pushVariant(mode: 'with-tags' | 'all-tags' | 'force-lease' | 'force', label: string, repoPath?: string) {
		if (mode !== 'all-tags' && blockedFor('push', repoPath)) return;
		const useRemote = remoteFor(repoPath);
		const branch = infoFor(repoPath)?.current;
		await runGitOp(watchScope, 'isPushing', async () => {
			try {
				const result = await ws.http('git:push-advanced', {
					projectId,
					mode,
					remote: useRemote,
					branch,
					repoPath
				});
				if (!result.success) {
					showError('Could not push', result.message);
				} else {
					await Promise.all([loadBranches(), loadPushTarget()]);
					await loadTags();
					showSuccess('Pushed', `${label} to ${useRemote}.`);
				}
			} catch (err) {
				debug.error('git', 'Push variant failed:', err);
				showError('Could not push', err instanceof Error ? err.message : undefined);
			}
		}, repoPath, branch);
	}

	async function fetchAll(repoPath?: string) {
		await runGitOp(watchScope, 'isFetching', async () => {
			try {
				await ws.http('git:fetch-all', { projectId, repoPath });
				await loadBranches();
				await loadTags();
				showSuccess('Fetched', 'Fetched all remotes and pruned stale branches.');
			} catch (err) {
				debug.error('git', 'Fetch all failed:', err);
				showError('Could not fetch', err instanceof Error ? err.message : undefined);
			}
		}, repoPath);
	}

	/**
	 * Make the current branch exactly match its remote. Previewed first, from a
	 * fresh fetch, so the confirmation names what will actually be lost rather
	 * than a generic warning.
	 */
	async function forcePull(repoPath?: string) {
		if (blockedFor('force pull', repoPath)) return;
		const pid = projectId;
		const remote = remoteFor(repoPath);
		const branch = infoFor(repoPath)?.current ?? '';
		let preview: GitForcePullPreview | null = null;
		await runGitOp(watchScope, 'isFetching', async () => {
			try {
				preview = await ws.http('git:force-pull-preview', { projectId: pid, remote, branch, repoPath });
			} catch (err) {
				debug.error('git', 'Force pull preview failed:', err);
				showError('Could not force-pull', err instanceof Error ? err.message : undefined);
			}
		}, repoPath, remote);
		const p = preview as GitForcePullPreview | null;
		if (!p) return;

		const lines: string[] = [];
		if (p.localCommits > 0) {
			lines.push(`• ${p.localCommits} local commit${p.localCommits > 1 ? 's' : ''} not on the remote will leave the branch (the previous tip stays in the reflog).`);
		}
		if (p.changedFiles > 0) {
			lines.push(`• ${p.changedFiles} file${p.changedFiles > 1 ? 's' : ''} with uncommitted changes will be stashed first.`);
		}
		if (p.collidingUntracked.length > 0) {
			const sample = p.collidingUntracked.slice(0, 3).join(', ');
			const more = p.collidingUntracked.length > 3 ? ` and ${p.collidingUntracked.length - 3} more` : '';
			lines.push(`• Untracked files the remote also has will be stashed too: ${sample}${more}.`);
		}
		if (p.incomingCommits > 0) {
			lines.push(`• ${p.incomingCommits} commit${p.incomingCommits > 1 ? 's' : ''} will arrive from ${p.target}.`);
		}
		if (p.localCommits === 0 && p.changedFiles === 0 && p.collidingUntracked.length === 0) {
			if (p.incomingCommits === 0) {
				showInfo('Already in sync', `"${branch}" already matches ${p.target}.`);
				return;
			}
		}
		requestConfirm({
			title: 'Force Pull',
			message: `Reset "${branch}" to exactly match ${p.target}?\n${lines.join('\n')}`,
			type: p.localCommits > 0 ? 'error' : 'warning',
			confirmText: 'Force Pull',
			onConfirm: () => void runForcePull(repoPath, remote, branch, p.target)
		});
	}

	async function runForcePull(repoPath: string | undefined, remote: string, branch: string, target: string) {
		const pid = projectId;
		await runGitOp(watchScope, 'isPulling', async () => {
			try {
				const result = await ws.http('git:force-pull', { projectId: pid, remote, branch, repoPath });
				await loadAll();
				await loadStash();
				await refreshLogIfVisible();
				const parts = [`"${branch}" now matches ${target} (${result.newHead}).`];
				if (result.discardedCommits > 0) {
					parts.push(
						`${result.discardedCommits} local commit${result.discardedCommits > 1 ? 's were' : ' was'} dropped — the previous tip was ${result.previousHead}; Browse reflog in the More menu recovers it.`
					);
				}
				if (result.stashMessage) parts.push('Your uncommitted changes are saved in the stash.');
				showSuccess('Force-pulled', parts.join(' '));
			} catch (err) {
				debug.error('git', 'Force pull failed:', err);
				showError('Could not force-pull', err instanceof Error ? err.message : undefined);
			}
		}, repoPath, branch);
	}

	/**
	 * Amend the last commit. `keep` folds the staged changes in under the same
	 * message; `message` rewrites the message from the commit box.
	 */
	function requestAmend(mode: 'keep' | 'message', repoPath?: string, message?: string) {
		if (blockedFor('amend', repoPath)) return;
		if (mode === 'keep' && stagedCountFor(repoPath) === 0) {
			showError('Nothing to amend', 'Stage the changes you want to add to the last commit first.');
			return;
		}
		const newMessage = message?.trim();
		if (mode === 'message' && !newMessage) {
			showError('No commit message', 'Type the new commit message in the message box first.');
			return;
		}
		const branch = infoFor(repoPath)?.current ?? '';
		const run = () => void runAmend(mode, repoPath, newMessage);
		if (headIsPushed(repoPath)) {
			requestConfirm({
				title: 'Amend Pushed Commit',
				message: `The last commit on "${branch}" is already on the remote. Amending rewrites it, so the branch will need a force push afterwards. Continue?`,
				type: 'warning',
				confirmText: 'Amend',
				onConfirm: run
			});
		} else {
			run();
		}
	}

	async function runAmend(mode: 'keep' | 'message', repoPath?: string, message?: string) {
		const pid = projectId;
		await runGitOp(watchScope, 'isCommitting', async () => {
			try {
				const { hash } = await ws.http('git:amend', {
					projectId: pid,
					...(mode === 'message' && message && { message }),
					repoPath
				});
				if (mode === 'message' && !repoPath && gitDraft.commitMessage.trim() === message) {
					setCommitDraft(pid, '');
					markGitUiDirty();
				}
				await loadAll();
				await refreshLogIfVisible();
				showSuccess('Commit amended', `The last commit is now ${hash.slice(0, 7)}.`);
			} catch (err) {
				debug.error('git', 'Amend failed:', err);
				showError('Could not amend', err instanceof Error ? err.message : undefined);
			}
		}, repoPath);
	}

	/** Delete local branches that are merged, or whose upstream was deleted. */
	async function pruneBranches(mode: 'merged' | 'gone', repoPath?: string) {
		const pid = projectId;
		let result: { defaultBranch: string | null; candidates: GitPruneCandidate[] };
		try {
			result = await ws.http('git:prune-candidates', { projectId: pid, mode, remote: remoteFor(repoPath), repoPath });
		} catch (err) {
			showError('Could not prune', err instanceof Error ? err.message : undefined);
			return;
		}
		const { defaultBranch, candidates } = result;
		if (candidates.length === 0) {
			showInfo(
				'Nothing to prune',
				mode === 'merged'
					? `No local branch is fully merged into ${defaultBranch ?? 'the default branch'}.`
					: 'No local branch tracks a deleted remote branch. Run Fetch all & prune first to pick up branches deleted on the remote.'
			);
			return;
		}
		const MAX_LISTED = 15;
		const lines = candidates.slice(0, MAX_LISTED).map(c =>
			`• ${c.name}${c.merged ? '' : ' — not merged'}`
		);
		if (candidates.length > MAX_LISTED) lines.push(`…and ${candidates.length - MAX_LISTED} more`);
		const unmerged = candidates.filter(c => !c.merged).length;
		const warning = unmerged > 0
			? `\n${unmerged} of them ${unmerged > 1 ? 'are' : 'is'} not merged into ${defaultBranch ?? 'the default branch'} (often a squash merge) — their commits stay reachable only through the reflog.`
			: '';
		requestConfirm({
			title: mode === 'merged' ? 'Prune Merged Branches' : 'Prune Gone Branches',
			message: `Delete ${candidates.length} local branch${candidates.length > 1 ? 'es' : ''}?\n${lines.join('\n')}${warning}`,
			type: unmerged > 0 ? 'error' : 'warning',
			confirmText: 'Delete Branches',
			onConfirm: () => void runPrune(candidates.map(c => c.name), repoPath)
		});
	}

	async function runPrune(names: string[], repoPath?: string) {
		const pid = projectId;
		await runGitOp(watchScope, 'isBranching', async () => {
			try {
				const result = await ws.http('git:delete-branches', { projectId: pid, names, repoPath });
				await loadBranches();
				if (result.failed.length > 0) {
					showError(
						'Some branches were kept',
						result.failed.map(f => `${f.name}: ${f.message}`).join('\n')
					);
				}
				if (result.deleted.length > 0) {
					showSuccess('Branches pruned', `Deleted ${result.deleted.length} branch${result.deleted.length > 1 ? 'es' : ''}.`);
				}
			} catch (err) {
				debug.error('git', 'Prune failed:', err);
				showError('Could not prune', err instanceof Error ? err.message : undefined);
			}
		}, repoPath);
	}

	async function undoCommit(mode: 'soft' | 'mixed' | 'hard', repoPath?: string) {
		await runMore(async () => {
			try {
				await ws.http('git:undo-commit', { projectId, mode, repoPath });
				await loadAll();
				await refreshLogIfVisible();
				const detail =
					mode === 'soft'
						? 'Changes kept staged.'
						: mode === 'mixed'
							? 'Changes kept in working tree.'
							: 'Changes discarded.';
				showSuccess('Commit undone', detail);
			} catch (err) {
				debug.error('git', 'Undo commit failed:', err);
				showError('Could not undo the commit', err instanceof Error ? err.message : undefined);
			}
		}, repoPath);
	}

	/**
	 * Undo from the More menu. Like the branch list's undo, a commit that is
	 * already on the remote gets a warning first: undoing it diverges the branch
	 * and the next push has to be a force push.
	 */
	function requestUndo(mode: 'soft' | 'mixed' | 'hard', repoPath?: string) {
		if (blockedFor('undo the last commit', repoPath)) return;
		const branch = infoFor(repoPath)?.current ?? '';
		const pushedNote = headIsPushed(repoPath)
			? `\nThe commit is already on the remote, so "${branch}" will diverge from it and need a force push later.`
			: '';
		if (mode === 'hard') {
			requestConfirm({
				title: 'Undo Last Commit (discard)',
				message: `Undo the last commit and discard all its changes? This cannot be undone.${pushedNote}`,
				type: 'error',
				confirmText: 'Discard',
				onConfirm: () => void undoCommit('hard', repoPath)
			});
		} else if (pushedNote) {
			requestConfirm({
				title: 'Undo Pushed Commit',
				message: `Undo the last commit and keep its changes ${mode === 'soft' ? 'staged' : 'in the working tree'}?${pushedNote}`,
				type: 'warning',
				confirmText: 'Undo',
				onConfirm: () => void undoCommit(mode, repoPath)
			});
		} else {
			void undoCommit(mode, repoPath);
		}
	}

	// Undo the HEAD commit of the current branch from the branch list.
	// Soft-reset keeps the changes staged and restores the commit message
	// into the draft input so the user can tweak and re-commit. If the
	// branch is already pushed (ahead === 0 on a tracked branch), warn that
	// a force push will be needed to update the remote afterwards.
	async function handleUndoHeadCommit(commit: GitCommit, branch: GitBranch, repoPath?: string) {
		const info = repoPath
			? branchInfo?.nested?.find(n => n.path === repoPath)?.info
			: branchInfo;
		const pushed = info ? pushedBranchNamesFromInfo(info) : pushedBranchNames;
		const isPushed = pushed.has(branch.name) && branch.ahead === 0;
		const branchKey = branchCommitStateKey(branch.name, repoPath);
		const doUndo = async () => {
			await runMore(async () => {
				try {
					await ws.http('git:undo-commit', { projectId, mode: 'soft', repoPath });
					gitDraft.commitMessage = commit.message;
					await loadAll();
					if (branchCommitState[branchKey]) {
						branchCommitState = {
							...branchCommitState,
							[branchKey]: { commits: [], isLoading: false, hasMore: true, skip: 0 }
						};
						await loadBranchCommits(branch.name, true, repoPath);
					}
					await refreshLogIfVisible();
					showSuccess(
						'Commit undone',
						'Changes kept staged. Commit message restored to the input — edit and re-commit when ready.'
					);
				} catch (err) {
					debug.error('git', 'Undo HEAD commit failed:', err);
					showError('Could not undo the commit', err instanceof Error ? err.message : undefined);
				}
			}, repoPath);
		};
		if (isPushed) {
			requestConfirm({
				title: 'Undo Pushed Commit',
				message: `This commit has been pushed to the remote. Undoing it locally will diverge "${branch.name}" from the remote — you'll need to force push to update it later. Continue?`,
				type: 'warning',
				confirmText: 'Undo & Force Push Later',
				onConfirm: () => void doUndo()
			});
		} else {
			void doUndo();
		}
	}

	async function revertLast(repoPath?: string) {
		if (blockedFor('revert', repoPath)) return;
		await runMore(async () => {
			try {
				const result = await ws.http('git:revert', { projectId, repoPath });
				if (!result.success) {
					if (gitStatus.conflicted.length > 0 || result.message.includes('conflict')) {
						await loadAll();
						await loadConflicts();
						showConflictResolver = true;
					} else {
						showError('Could not revert', result.message);
					}
				} else {
					await loadAll();
					await refreshLogIfVisible();
					showSuccess('Commit reverted', 'Created a new commit that undoes the last one.');
				}
			} catch (err) {
				debug.error('git', 'Revert failed:', err);
				showError('Could not revert', err instanceof Error ? err.message : undefined);
			}
		}, repoPath);
	}

	async function npmVersion(bump: 'patch' | 'minor' | 'major', repoPath?: string) {
		await runMore(async () => {
			try {
				const result = await ws.http('git:npm-version', { projectId, bump, repoPath });
				if (!result.success) {
					showError('Could not change the version', result.message);
				} else {
					await loadAll();
					await refreshLogIfVisible();
					showSuccess('Version changed', `Package is now ${result.version}.`);
				}
			} catch (err) {
				debug.error('git', 'npm version failed:', err);
				showError('Could not change the version', err instanceof Error ? err.message : undefined);
			}
		}, repoPath);
	}

	/** List what a clean would delete, then confirm with that list in hand. */
	async function confirmClean(includeIgnored: boolean, repoPath?: string) {
		// A detached HEAD is fine to clean; an operation in progress is not.
		const operation = infoFor(repoPath)?.operation;
		if (operation) {
			showError('Could not clean', `A ${operation} is in progress — finish or abort it first.`);
			return;
		}
		let paths: string[];
		try {
			({ paths } = await ws.http('git:clean-preview', { projectId, includeIgnored, repoPath }));
		} catch (err) {
			showError('Could not clean', err instanceof Error ? err.message : undefined);
			return;
		}
		if (paths.length === 0) {
			showInfo(
				'Nothing to clean',
				includeIgnored ? 'There are no untracked or ignored files.' : 'There are no untracked files.'
			);
			return;
		}
		const MAX_LISTED = 12;
		const lines = paths.slice(0, MAX_LISTED).map(p => `• ${p}`);
		if (paths.length > MAX_LISTED) lines.push(`…and ${paths.length - MAX_LISTED} more`);
		// Ignored files are where the expensive and the irreplaceable live.
		const notable = includeIgnored
			? paths.filter(p => /(^|\/)(\.env[^/]*|node_modules\/?)$/.test(p))
			: [];
		const notableNote = notable.length > 0
			? `\nThis includes ${notable.slice(0, 4).join(', ')}${notable.length > 4 ? '…' : ''} — environment files and installed dependencies.`
			: '';
		requestConfirm({
			title: includeIgnored ? 'Clean Untracked & Ignored Files' : 'Clean Untracked Files',
			message: `Permanently delete ${paths.length} item${paths.length > 1 ? 's' : ''}? This cannot be undone.\n${lines.join('\n')}${notableNote}`,
			type: 'error',
			confirmText: 'Delete',
			onConfirm: () => void cleanUntracked(includeIgnored, repoPath)
		});
	}

	async function cleanUntracked(includeIgnored: boolean, repoPath?: string) {
		await runMore(async () => {
			try {
				await ws.http('git:clean', { projectId, includeIgnored, repoPath });
				await loadStatus();
				showSuccess('Cleaned', includeIgnored ? 'Removed untracked and ignored files.' : 'Removed untracked files.');
			} catch (err) {
				debug.error('git', 'Clean failed:', err);
				showError('Could not clean', err instanceof Error ? err.message : undefined);
			}
		}, repoPath);
	}

	async function optimizeRepo(repoPath?: string) {
		await runMore(async () => {
			try {
				await ws.http('git:gc', { projectId, repoPath });
				showSuccess('Optimized', 'Repository garbage collection complete.');
			} catch (err) {
				debug.error('git', 'Optimize failed:', err);
				showError('Could not optimize', err instanceof Error ? err.message : undefined);
			}
		}, repoPath);
	}

	async function updateSubmodules(repoPath?: string) {
		await runMore(async () => {
			try {
				const result = await ws.http('git:submodule-update', { projectId, repoPath });
				await loadAll();
				showSuccess('Submodules updated', result.message);
			} catch (err) {
				debug.error('git', 'Submodule update failed:', err);
				showError('Could not update the submodules', err instanceof Error ? err.message : undefined);
			}
		}, repoPath);
	}

	/**
	 * One handler for the workspace's repo and every nested one: the More menu
	 * offers the same actions in both, and the nested copy of this switch had
	 * already drifted.
	 */
	function handleMoreAction(action: GitMoreAction, options?: { message?: string }, repoPath?: string) {
		switch (action) {
			case 'amend-no-edit':
				return requestAmend('keep', repoPath);
			case 'amend-message':
				return requestAmend('message', repoPath, options?.message);
			case 'sync':
				return void runPull({ repoPath, thenPush: true });
			case 'pull-merge':
				return void runPull({ repoPath, mode: 'merge' });
			case 'pull-rebase':
				return void runPull({ repoPath, mode: 'rebase' });
			case 'pull-ff-only':
				return void runPull({ repoPath, mode: 'ff-only' });
			case 'fetch-remote':
				return void handleFetch(repoPath);
			case 'fetch-all':
				return void fetchAll(repoPath);
			case 'push-follow-tags':
				return void pushVariant('with-tags', 'Pushed branch with tags', repoPath);
			case 'push-all-tags':
				return void pushVariant('all-tags', 'Pushed all tags', repoPath);
			case 'merge-branch':
				return void openMergeBranchModal(repoPath);
			case 'rebase-onto':
				return void openMergeBranchModal(repoPath, 'rebase');
			case 'return-to-branch':
				return void returnToPreviousBranch(repoPath);
			case 'set-upstream':
				// The menu hides this for nested repos: the editor is scoped to the
				// workspace's own repository.
				return openUpstreamModal();
			case 'prune-merged':
				return void pruneBranches('merged', repoPath);
			case 'prune-gone':
				return void pruneBranches('gone', repoPath);
			case 'undo-soft':
				return requestUndo('soft', repoPath);
			case 'undo-mixed':
				return requestUndo('mixed', repoPath);
			case 'undo-hard':
				return requestUndo('hard', repoPath);
			case 'revert-last':
				return void revertLast(repoPath);
			case 'npm-patch':
			case 'npm-minor':
			case 'npm-major': {
				const bump = action.replace('npm-', '') as 'patch' | 'minor' | 'major';
				return requestConfirm({
					title: `npm version ${bump}`,
					message: `Bump the package version (${bump}) and create a version commit and tag? Requires a clean working tree.`,
					type: 'info',
					confirmText: 'Bump Version',
					onConfirm: () => void npmVersion(bump, repoPath)
				});
			}
			case 'stash-apply':
				return void applyLatestStash(repoPath);
			case 'stash-untracked':
				return openStashPrompt('untracked', repoPath);
			case 'reflog':
				return openReflog(repoPath);
			case 'submodule-update':
				return void updateSubmodules(repoPath);
			case 'gc':
				return void optimizeRepo(repoPath);
			case 'force-pull':
				return void forcePull(repoPath);
			case 'push-force-lease': {
				const branch = infoFor(repoPath)?.current;
				return requestConfirm({
					title: 'Force Push (with lease)',
					message: `Force push "${branch}" to ${remoteFor(repoPath)}? This overwrites the remote branch but aborts if someone else has pushed.`,
					type: 'warning',
					confirmText: 'Force Push',
					onConfirm: () => void pushVariant('force-lease', 'Force-pushed branch', repoPath)
				});
			}
			case 'push-force': {
				const branch = infoFor(repoPath)?.current;
				return requestConfirm({
					title: 'Force Push',
					message: `Force push "${branch}" to ${remoteFor(repoPath)}? This unconditionally overwrites the remote branch and can destroy others' commits.`,
					type: 'error',
					confirmText: 'Force Push',
					onConfirm: () => void pushVariant('force', 'Force-pushed branch', repoPath)
				});
			}
			case 'clean-untracked':
				return void confirmClean(false, repoPath);
			case 'clean-ignored':
				return void confirmClean(true, repoPath);
		}
	}

	// ============================
	// Conflict Resolution
	// ============================

	async function resolveConflict(
		filePath: string,
		resolution: GitConflictResolution,
		customContent?: string
	) {
		await runGitOp(watchScope, 'isResolving', async () => {
		try {
			await ws.http('git:resolve-conflict', { projectId, filePath, resolution, customContent });
			await loadConflicts();
			await loadStatus();
			await loadOperationState();
			if (conflictFiles.length === 0) {
				showConflictResolver = false;
			}
		} catch (err) {
			debug.error('git', 'Failed to resolve conflict:', err);
			// The backend refuses to stage leftover `<<<<<<<` markers, and that
			// refusal is the whole point — it has to reach the user, not the log.
			showError(
				'Could not resolve',
				err instanceof Error ? err.message : undefined
			);
		}
		});
	}

	// ============================
	// AI conflict brief
	// ============================
	//
	// This used to paste every conflicted file's ENTIRE contents into the chat
	// message — tens of thousands of tokens for a handful of files, repeated on
	// every retry. The agent already has file-reading tools, so the full text was
	// redundant; what it actually lacked was the context git holds and the file
	// system does not: which operation is running, and which side is which.
	//
	// So we send a brief plus a hard-capped excerpt of the conflicting regions
	// only, and tell the agent to read the rest itself.

	/** Max characters of conflict excerpt inlined into one chat message. */
	const AI_CONFLICT_EXCERPT_BUDGET = 8 * 1024;
	/** Max lines kept from either side of a single conflict. */
	const AI_CONFLICT_SIDE_LINES = 40;

	function clampLines(text: string, maxLines: number): string {
		const lines = text.split('\n');
		if (lines.length <= maxLines) return text;
		const omitted = lines.length - maxLines;
		return [...lines.slice(0, maxLines), `… ${omitted} more line${omitted === 1 ? '' : 's'}`].join('\n');
	}

	/** One-line description of what the two sides did to a path. */
	function describeConflictForAI(file: GitConflictFile, ours: string, theirs: string): string {
		if (file.omitReason === 'binary') return 'binary file — pick one side, no text merge is possible';
		if (file.omitReason === 'too-large') return 'file too large to inline — read it directly';
		switch (file.kind) {
			case 'both-modified':
			case 'both-added': {
				const count = file.markers.length;
				if (count === 0) return 'conflicted, but no markers found — inspect the file';
				const lines = file.markers.slice(0, 8).map((m) => m.ourStart + 1).join(', ');
				const more = file.markers.length > 8 ? ', …' : '';
				return `${count} conflict${count === 1 ? '' : 's'} at line${count === 1 ? '' : 's'} ${lines}${more}`;
			}
			case 'added-by-us':
				return `added on ${ours} only — keep it or delete it`;
			case 'added-by-them':
				return `added on ${theirs} only — keep it or delete it`;
			case 'deleted-by-us':
				return `deleted on ${ours}, modified on ${theirs} — keep it or delete it`;
			case 'deleted-by-them':
				return `modified on ${ours}, deleted on ${theirs} — keep it or delete it`;
			case 'both-deleted':
				return 'deleted on both sides — resolve with `git rm`';
		}
	}

	/**
	 * The shared header: what git is doing, and what `ours`/`theirs` mean right
	 * now. During a rebase those two words are inverted relative to a merge, which
	 * is the single most common way an AI-assisted resolution goes wrong.
	 */
	function buildConflictHeader(): { text: string; ours: string; theirs: string } {
		const state = operationState;
		const ours = state?.oursLabel || 'ours (HEAD)';
		const theirs = state?.theirsLabel || 'theirs (incoming)';
		const lines: string[] = [];

		if (state?.operation === 'rebase') {
			const progress = state.step && state.total ? ` (commit ${state.step} of ${state.total})` : '';
			lines.push(`A rebase is in progress${progress}.`);
			lines.push(
				`Because this is a rebase the sides are inverted from a merge: \`ours\` is \`${ours}\` (the branch being rebased onto) and \`theirs\` is ${theirs}. Keep both sets of changes unless they genuinely contradict.`
			);
		} else if (state?.operation === 'merge') {
			lines.push(`A merge is in progress: \`ours\` is \`${ours}\`, \`theirs\` is \`${theirs}\`.`);
		} else if (state?.operation === 'cherry-pick' || state?.operation === 'revert') {
			lines.push(
				`A ${state.operation} is in progress: \`ours\` is \`${ours}\`, \`theirs\` is \`${theirs}\`.`
			);
		} else if (state?.stashConflict) {
			lines.push('A stash could not be applied cleanly: `ours` is the working tree, `theirs` is the stashed change.');
		} else {
			lines.push(`Conflicts are outstanding: \`ours\` is \`${ours}\`, \`theirs\` is \`${theirs}\`.`);
		}

		if (state?.currentCommit) lines.push(`Commit being applied: "${state.currentCommit}".`);

		return { text: lines.join('\n'), ours, theirs };
	}

	/** Instructions block, including the right cwd for conflicts inside sub-repos. */
	function buildConflictInstructions(files: GitConflictFile[]): string {
		const lines = [
			'For each file: read it, resolve the conflict, remove every conflict marker, then stage it with `git add <path>`.',
			'Resolve add/delete conflicts with `git add <path>` to keep the file or `git rm <path>` to drop it.'
		];

		const nestedNotes = new Set<string>();
		for (const file of files) {
			const nested = branchInfo?.nested?.find((n) => file.path.startsWith(n.relPath + '/'));
			if (nested) nestedNotes.add(nested.relPath);
		}
		if (nestedNotes.size > 0) {
			lines.push(
				`Paths under ${[...nestedNotes].map((p) => `\`${p}/\``).join(', ')} belong to nested git repositories — run \`git add\`/\`git rm\` for those from inside that directory, not the project root.`
			);
		}

		lines.push(
			'Do not run `git rebase --continue`, `git merge --continue` or `git commit` — I will finish the operation from the Git panel once everything is staged.'
		);
		return lines.join('\n');
	}

	/** Conflict regions only, hard-capped. Never the whole file. */
	function buildConflictExcerpts(
		files: GitConflictFile[],
		ours: string,
		theirs: string
	): { text: string; omitted: number } {
		const blocks: string[] = [];
		let used = 0;
		let omitted = 0;

		for (const file of files) {
			for (const [index, marker] of file.markers.entries()) {
				const block = [
					`--- ${file.path} · conflict ${index + 1} of ${file.markers.length} (line ${marker.ourStart + 1}) ---`,
					`<<<<<<< ours: ${ours}`,
					clampLines(marker.ourContent, AI_CONFLICT_SIDE_LINES),
					'=======',
					clampLines(marker.theirContent, AI_CONFLICT_SIDE_LINES),
					`>>>>>>> theirs: ${theirs}`
				].join('\n');

				if (used + block.length > AI_CONFLICT_EXCERPT_BUDGET) {
					omitted++;
					continue;
				}
				blocks.push(block);
				used += block.length;
			}
		}

		return { text: blocks.join('\n\n'), omitted };
	}

	function buildConflictPrompt(files: GitConflictFile[]): string {
		const header = buildConflictHeader();
		const list = files
			.map((f, i) => `${i + 1}. \`${f.path}\` — ${describeConflictForAI(f, header.ours, header.theirs)}`)
			.join('\n');
		const excerpts = buildConflictExcerpts(files, header.ours, header.theirs);

		const sections = [
			`Resolve the git conflicts in this repository.`,
			header.text,
			`Conflicted file${files.length === 1 ? '' : 's'} (${files.length}):\n${list}`
		];

		if (excerpts.text) {
			const note = excerpts.omitted > 0
				? ` ${excerpts.omitted} further conflict${excerpts.omitted === 1 ? ' was' : 's were'} left out to save context — read those files directly.`
				: '';
			sections.push(
				`Conflict regions (excerpt only — open the files for surrounding context):${note}\n\n${excerpts.text}`
			);
		}

		sections.push(buildConflictInstructions(files));
		return sections.join('\n\n');
	}

	async function sendConflictPrompt(files: GitConflictFile[]) {
		if (files.length === 0) return;
		const prompt = buildConflictPrompt(files);
		showConflictResolver = false;
		showPanel('chat');
		try {
			await chatService.sendMessage(prompt);
		} catch (err) {
			debug.error('git', 'Failed to send AI conflict resolution prompt:', err);
			showError(
				'Could not send it to the AI',
				err instanceof Error ? err.message : undefined
			);
		}
	}

	async function resolveWithAI(filePath: string) {
		const file = conflictFiles.find((f) => f.path === filePath);
		if (!file) return;
		await sendConflictPrompt([file]);
	}

	async function resolveAllWithAI() {
		await sendConflictPrompt(conflictFiles);
	}

	/**
	 * Abort from inside the resolver. The repo is picked from the file the user is
	 * actually looking at, not from `conflictFiles[0]` — with conflicts in both the
	 * outer repo and a sub-repo, that guess aborted whichever happened to sort
	 * first and then closed the dialog as if everything was done.
	 */
	async function abortMerge() {
		const focusedPath = conflictInitialPath || conflictFiles[0]?.path;
		const repoPath = focusedPath ? nestedRepoPathFor(focusedPath) : undefined;
		const state = repoPath
			? nestedOperations[
					branchInfo?.nested?.find((n) => n.path === repoPath)?.relPath ?? ''
				]
			: operationState;

		confirmAbortOperation(
			state ?? {
				operation: null,
				oursLabel: 'ours',
				theirsLabel: 'theirs',
				unmergedCount: conflictFiles.length,
				canContinue: false,
				canSkip: false,
				stashConflict: false
			},
			repoPath
		);
	}

	function openConflictResolver(path: string) {
		conflictInitialPath = path;
		loadConflicts().then(() => {
			showConflictResolver = true;
		});
	}

	// ============================
	// Stash Operations
	// ============================

	async function loadStash() {
		if (!projectId) return;
		isStashLoading = true;
		try {
			const mainStashes = await ws.http('git:stash-list', { projectId }) as GitStashEntry[];
			const allStashes: StashEntryExtended[] = mainStashes.map(s => ({ ...s }));

			if (branchInfo?.nested) {
				for (const nested of branchInfo.nested) {
					try {
						const nestedStashes = await ws.http('git:stash-list', { projectId, repoPath: nested.path }) as GitStashEntry[];
						allStashes.push(...nestedStashes.map(s => ({
							...s,
							repoPath: nested.path,
							repoRelPath: nested.relPath
						})));
					} catch {
						// Skip loading stash for failed nested repos
					}
				}
			}
			stashEntries = allStashes;
		} catch (err) {
			debug.error('git', 'Failed to load stash list:', err);
		} finally {
			isStashLoading = false;
		}
	}

	async function handleStashSave() {
		await runGitOp(watchScope, 'isStashing', async () => {
		try {
			await ws.http('git:stash-save', {
				projectId,
				message: stashMessage.trim() || undefined,
				staged: stashScope === 'staged',
				includeUntracked: stashScope === 'untracked',
				repoPath: stashRepoPath
			});
			stashMessage = '';
			showStashSaveForm = false;
			stashScope = 'all';
			stashRepoPath = undefined;
			await Promise.all([loadStash(), loadStatus()]);
		} catch (err) {
			debug.error('git', 'Stash save failed:', err);
			showError('Could not stash', err instanceof Error ? err.message : undefined);
		}
		}, stashRepoPath);
	}

	/**
	 * Triggered by the stash icon in the Staged section header. Jumps to the
	 * More → Stash sub-tab, opens the stash-save form pre-scoped to the given
	 * scope, and focuses the message input so the user can type a description
	 * and submit.
	 */
	function openStashPrompt(scope: 'all' | 'untracked' | 'staged' = 'all', repoPath?: string) {
		stashMessage = '';
		stashScope = scope;
		stashRepoPath = repoPath;
		showStashSaveForm = true;
		moreSubTab = 'stash';
		switchToView('more');
		// Focus the message input after Svelte paints the form. Using
		// rAF + small delay because the panel may need to switch/scroll
		// before the input is visible and focusable.
		requestAnimationFrame(() => {
			setTimeout(() => {
				const el = document.querySelector<HTMLInputElement>('[data-stash-message-input]');
				el?.focus();
				el?.scrollIntoView({ block: 'center', behavior: 'smooth' });
			}, 50);
		});
	}

	function getStashKey(entry: StashEntryExtended): string {
		return entry.repoPath ? `${entry.repoPath}::${entry.index}` : `${entry.index}`;
	}

	// Stash actions are addressed by POSITION, so a duplicate request is not a
	// wasted round trip but a different stash: `git stash pop stash@{0}` twice
	// pops stash@{0}, then whatever re-indexed into its place. The guard is what
	// makes the second click impossible, and `isStashing` disables the section's
	// buttons so it reads as busy rather than as nothing happening.
	/**
	 * Restore a stash. `apply` keeps the entry, `pop` removes it on success —
	 * apply is the safer choice when the changes might conflict, because a
	 * conflicted pop is easy to abort into a state where the work looks lost.
	 */
	async function handleStashRestore(entry: StashEntryExtended, mode: 'pop' | 'apply' = 'pop') {
		const verb = mode === 'pop' ? 'Pop' : 'Apply';
		await runGitOp(watchScope, 'isStashing', async () => {
		try {
			const endpoint = mode === 'pop' ? 'git:stash-pop' : 'git:stash-apply';
			const result = await ws.http(endpoint, { projectId, index: entry.index, repoPath: entry.repoPath });
			await Promise.all([loadStash(), loadStatus()]);
			await loadOperationState();
			if (!result.success && result.hasConflicts) {
				await loadConflicts();
				const count = conflictFiles.length;
				showError(
					'The stash has conflicts',
					`Applied the stash but ${count} file${count === 1 ? '' : 's'} ${count === 1 ? 'has' : 'have'} conflicts. Opening the resolver — the stash is still saved in case you need to abort.`
				);
				conflictInitialPath = conflictFiles[0]?.path ?? null;
				showConflictResolver = true;
			} else if (result.success) {
				showSuccess(
					'Stash applied',
					mode === 'pop'
						? 'Stash popped successfully.'
						: 'Stash applied — the entry is still in the list.'
				);
			}
		} catch (err) {
			debug.error('git', `Stash ${mode} failed:`, err);
			const msg = err instanceof Error ? err.message : 'Unknown error';
			showError(
				`Could not ${mode} the stash`,
				msg.replace(/^git stash (pop|apply) failed:\s*/i, '').trim() || msg
			);
		}
		}, entry.repoPath);
	}

	function handleStashPop(entry: StashEntryExtended) {
		return handleStashRestore(entry, 'pop');
	}

	async function handleStashDrop(entry: StashEntryExtended) {
		const stashName = entry.repoRelPath ? `${entry.repoRelPath} stash@{${entry.index}}` : `stash@{${entry.index}}`;
		requestConfirm({
			title: 'Drop Stash',
			message: `Drop ${stashName}? This cannot be undone.`,
			type: 'error',
			confirmText: 'Drop',
			onConfirm: async () => {
				await runGitOp(watchScope, 'isStashing', async () => {
					try {
						await ws.http('git:stash-drop', { projectId, index: entry.index, repoPath: entry.repoPath });
						await loadStash();
					} catch (err) {
						debug.error('git', 'Stash drop failed:', err);
						showError('Could not drop the stash', err instanceof Error ? err.message : undefined);
					}
				}, entry.repoPath);
			}
		});
	}

	/**
	 * Format an ISO date string as a compact relative time (e.g. "2h ago",
	 * "3d ago"). Mirrors the helper used in HistoryModal so
	 * the user sees the same wording in the source control and history
	 * views. Used for both stash entries and branch last-commit dates.
	 */
	function formatRelativeTime(iso: string | undefined): string {
		if (!iso) return '';
		const date = new Date(iso).getTime();
		if (Number.isNaN(date)) return '';
		const diffMs = Date.now() - date;
		const diffMins = Math.floor(diffMs / 1000 / 60);
		const diffHours = Math.floor(diffMins / 60);
		const diffDays = Math.floor(diffHours / 24);
		if (diffMins < 1) return 'just now';
		if (diffMins < 60) return `${diffMins}m ago`;
		if (diffHours < 24) return `${diffHours}h ago`;
		if (diffDays < 7) return `${diffDays}d ago`;
		if (diffDays < 30) return `${Math.floor(diffDays / 7)}w ago`;
		if (diffDays < 365) return `${Math.floor(diffDays / 30)}mo ago`;
		return `${Math.floor(diffDays / 365)}y ago`;
	}

	async function loadStashFiles(entry: StashEntryExtended) {
		if (!projectId) return;
		const key = getStashKey(entry);
		stashFileState = { ...stashFileState, [key]: { files: stashFileState[key]?.files ?? [], isLoading: true } };
		try {
			const diffs = await ws.http('git:stash-diff', { projectId, index: entry.index, repoPath: entry.repoPath });
			stashFileState = { ...stashFileState, [key]: { files: diffs, isLoading: false } };
		} catch (err) {
			debug.error('git', 'Failed to load stash diff:', err);
			stashFileState = { ...stashFileState, [key]: { files: [], isLoading: false } };
		}
	}

	function toggleStashExpanded(entry: StashEntryExtended) {
		const key = getStashKey(entry);
		const next = new Set(expandedStashes);
		if (next.has(key)) {
			next.delete(key);
		} else {
			next.add(key);
			if (!stashFileState[key]?.files.length) void loadStashFiles(entry);
		}
		expandedStashes = next;
	}

	/** Open a single file from a stash in the diff editor. */
	function viewStashFileDiff(file: GitFileDiff, entry: StashEntryExtended) {
		const path = file.newPath || file.oldPath;
		if (!path) return;
		const fileName = path.split(/[\\/]/).pop() || path;
		const key = getStashKey(entry);
		const tabId = `stash:${key}:${path}`;
		openTabs = [{
			id: tabId,
			filePath: path,
			fileName,
			section: 'stash',
			diff: file,
			diffs: [],
			isLoading: false,
			status: file.status
		}];
		activeTabId = tabId;
		if (!isTwoColumnMode) viewMode = 'diff';
		markGitUiDirty();
	}

	// ============================
	// Tag Operations
	// ============================

	async function loadTags() {
		if (!projectId) return;
		isTagsLoading = true;
		try {
			const mainTags = await ws.http('git:tags', { projectId }) as GitTag[];
			const allTags: TagExtended[] = mainTags.map(t => ({ ...t }));

			if (branchInfo?.nested) {
				for (const nested of branchInfo.nested) {
					try {
						const nestedTags = await ws.http('git:tags', { projectId, repoPath: nested.path }) as GitTag[];
						allTags.push(...nestedTags.map(t => ({
							...t,
							repoPath: nested.path,
							repoRelPath: nested.relPath
						})));
					} catch {
						// Skip loading tags for failed nested repos
					}
				}
			}
			tags = allTags;
		} catch (err) {
			debug.error('git', 'Failed to load tags:', err);
		} finally {
			isTagsLoading = false;
		}
	}

	async function handleCreateTag() {
		if (!newTagName.trim()) return;
		await runGitOp(watchScope, 'isTagging', async () => {
		try {
			await ws.http('git:create-tag', {
				projectId,
				name: newTagName.trim(),
				message: newTagMessage.trim() || undefined,
				repoPath: tagRepoPath
			});
			newTagName = '';
			newTagMessage = '';
			showCreateTagForm = false;
			tagRepoPath = undefined;
			await loadTags();
		} catch (err) {
			debug.error('git', 'Create tag failed:', err);
			showError('Could not create the tag', err instanceof Error ? err.message : undefined);
		}
		}, tagRepoPath);
	}

	async function handleDeleteTag(name: string, repoPath?: string) {
		const label = repoPath ? `tag "${name}" in submodule?` : `tag "${name}"?`;
		requestConfirm({
			title: 'Delete Tag',
			message: `Delete ${label}`,
			type: 'error',
			confirmText: 'Delete',
			onConfirm: async () => {
				await runGitOp(watchScope, 'isTagging', async () => {
					try {
						await ws.http('git:delete-tag', { projectId, name, repoPath });
						await loadTags();
					} catch (err) {
						debug.error('git', 'Delete tag failed:', err);
						showError('Could not delete the tag', err instanceof Error ? err.message : undefined);
					}
				}, repoPath);
			}
		});
	}

	async function handlePushTag(name: string, repoPath?: string) {
		await runGitOp(watchScope, 'isTagging', async () => {
		try {
			const result = await ws.http('git:push-tag', { projectId, name, repoPath });
			if (!result.success) {
				showError('Could not push the tag', result.message);
			} else {
				showSuccess('Tag pushed', `Successfully pushed tag "${name}" to remote.`);
			}
		} catch (err) {
			debug.error('git', 'Push tag failed:', err);
			showError('Could not push the tag', err instanceof Error ? err.message : undefined);
		}
		}, repoPath);
	}

	async function copyTagHash(hash: string, e: MouseEvent) {
		e.stopPropagation();
		if (await copyText(hash)) showCopied('Commit hash');
		else showCopied('Commit hash', false);
	}

	// ============================
	// Row actions
	// ============================
	// One list per row, shared by the main repository and nested ones. The row
	// shows what fits the panel's width as buttons; ⋯, a right-click or a
	// long-press opens all of it (see RowActions).

	function localBranchActions(branch: GitBranch, nested?: GitNestedRepoInfo): RowAction[] {
		const repoPath = nested?.path;
		const pushed = nested ? nestedPushedBranchNames(nested) : pushedBranchNames;
		const current = nested ? nested.info.current : branchInfo?.current;
		const branching = busyReason('isBranching', repoPath);
		const pushing = busyReason('isPushing', repoPath);
		const pulling = busyReason('isPulling', repoPath);
		const more = busyReason('isMoreBusy', repoPath);
		// On a remote under its own name, or tracking a branch with another one.
		const onRemote = pushed.has(branch.name) || !!branch.upstream;
		// A sub-repo's remotes are only read once its Remote tab is opened; until
		// then assume it has one, and let git say otherwise.
		const hasRemote = nested ? nestedRemotesList[nested.relPath]?.length !== 0 : remotes.length > 0;
		const copy: RowAction = { id: 'copy', label: 'Copy branch name', icon: 'lucide:copy', menuOnly: true, run: () => void copyBranchName(branch.name) };

		if (!branch.isCurrent) {
			const list: RowAction[] = [
				{ id: 'switch', label: 'Switch to this branch', icon: 'lucide:arrow-right', primary: true, disabled: !!branching, title: branching ?? undefined,
					run: () => nested ? void handleSwitchNestedBranch(nested, branch.name) : void switchBranch(branch.name) }
			];
			if (!pushed.has(branch.name) || branch.ahead > 0) {
				list.push({ id: 'push', label: branch.ahead > 0 ? `Push (${branch.ahead} ahead)` : 'Push branch to remote', icon: 'lucide:upload', tone: 'emerald', busy: isOpOn('isPushing', branch.name, repoPath),
					disabled: !!pushing, title: pushing ?? undefined, run: () => void handlePushBranch(branch.name, repoPath) });
			}
			if (hasRemote && onRemote) {
				list.push({ id: 'update', label: branch.behind > 0 ? `Update from remote (${branch.behind} behind)` : 'Update from remote', icon: 'lucide:download', tone: 'blue',
					menuOnly: branch.behind === 0, busy: isOpOn('isPulling', branch.name, repoPath), disabled: !!pulling, title: pulling ?? undefined,
					run: () => void updateBranchFromRemote(branch.name, repoPath) });
			}
			list.push(
				{ id: 'merge', label: `Merge into ${current ?? 'current branch'}`, icon: 'lucide:git-merge', tone: 'blue', disabled: !!more, title: more ?? undefined,
					run: () => nested ? mergeNestedBranch(branch.name, nested.path) : mergeBranch(branch.name) },
				{ id: 'rebase', label: `Rebase ${current ?? 'current branch'} onto this`, icon: 'lucide:git-pull-request-arrow', menuOnly: true, disabled: !!more,
					run: () => rebaseOntoBranch(branch.name, current, repoPath) },
				copy
			);
			list.push({ id: 'delete', label: 'Delete branch', icon: 'lucide:trash-2', tone: 'red', danger: true, disabled: !!branching, title: branching ?? undefined,
				run: () => branch.upstream && !branch.upstream.startsWith('./')
					? deleteBranchesWithUpstream([branch.name], repoPath)
					: nested ? handleDeleteNestedBranch(nested, branch.name) : void deleteBranch(branch.name) });
			return list;
		}

		// The current branch: what it needs is to sync, so that is what stays on
		// the row; Rename only when there is nothing to sync. Everything else about
		// syncing is always in the menu: "nothing to pull" is only as fresh as the
		// last fetch, so it is no reason to take Pull away.
		const pullAction = nested ? () => void handlePull(nested.path, getNestedSelectedRemote(nested)) : () => void handlePull();
		const needsPush = !pushed.has(branch.name) || branch.ahead > 0;
		const needsPull = branch.behind > 0;
		const notOnRemote = onRemote ? undefined : 'This branch is not on a remote yet. Push it first.';
		const list: RowAction[] = [];
		if (needsPush || hasRemote) {
			list.push({ id: 'push', label: branch.ahead > 0 ? `Push (${branch.ahead} ahead)` : needsPush ? `Push ${branch.name} to remote` : 'Push', icon: 'lucide:upload', tone: 'emerald',
				primary: needsPush, menuOnly: !needsPush, busy: isOpOn('isPushing', branch.name, repoPath), disabled: !!pushing, title: pushing ?? undefined,
				run: () => void handlePushBranch(branch.name, repoPath) });
		}
		if (hasRemote) {
			const fetching = busyReason('isFetching', repoPath);
			list.push(
				{ id: 'pull', label: needsPull ? `Pull (${branch.behind} behind)` : 'Pull', icon: 'lucide:download', tone: 'blue', primary: needsPull, menuOnly: !needsPull,
					busy: isOpOn('isPulling', branch.name, repoPath), disabled: !!pulling || !!notOnRemote, title: pulling ?? notOnRemote, run: pullAction },
				{ id: 'sync', label: 'Sync (pull, then push)', icon: 'lucide:arrow-down-up', menuOnly: true, disabled: !!pulling || !!notOnRemote, title: pulling ?? notOnRemote,
					run: () => handleMoreAction('sync', undefined, repoPath) },
				{ id: 'fetch', label: 'Fetch', icon: 'lucide:cloud-download', menuOnly: true, disabled: !!fetching, title: fetching ?? undefined,
					run: () => void handleFetch(repoPath) }
			);
		}
		list.push(
			{ id: 'rename', label: 'Rename branch', icon: 'lucide:pen-line', tone: 'orange', primary: !needsPush && !needsPull, disabled: !!branching,
				title: branching ?? undefined, run: () => void renameBranch(branch.name, repoPath) },
			copy
		);
		return list;
	}

	function branchCommitActions(commit: GitCommit, index: number, branch: GitBranch, nested?: GitNestedRepoInfo): RowAction[] {
		const repoPath = nested?.path;
		const pushed = nested ? nestedPushedBranchNames(nested) : pushedBranchNames;
		const info = nested ? nested.info : branchInfo;
		const more = busyReason('isMoreBusy', repoPath);
		const list: RowAction[] = [
			{ id: 'diffs', label: 'View all file diffs', icon: 'lucide:file-diff', primary: true, run: () => void handleViewCommitDiffs(commit, repoPath) },
			{ id: 'copy', label: 'Copy commit hash', icon: 'lucide:copy', menuOnly: true, run: () => void copyCommitHash(commit.hash) }
		];
		if (!branch.isCurrent) {
			list.push({ id: 'cherry-pick', label: `Cherry-pick onto ${info?.current ?? 'current branch'}`, icon: 'lucide:git-fork', tone: 'emerald',
				disabled: !!more, title: more ?? undefined, run: () => void handleCherryPick(commit.hash, repoPath) });
		} else if (index === 0) {
			const pushingNow = isOpOn('isPushing', branch.name, repoPath);
			if (pushingNow || !pushed.has(branch.name) || (info?.ahead ?? 0) > 0) {
				const pushing = busyReason('isPushing', repoPath);
				const diverged = pushed.has(branch.name) && (info?.ahead ?? 0) > 0 && (info?.behind ?? 0) > 0;
				const label = diverged
					? `Force push ${branch.name} (diverged: ${info?.ahead} ahead, ${info?.behind} behind)`
					: `Push ${branch.name} to remote`;
				list.push({ id: 'push', label, icon: 'lucide:upload', tone: 'emerald', busy: pushingNow, disabled: !!pushing, title: pushing ?? undefined,
					iconClass: diverged ? 'text-amber-500' : undefined, run: () => void handlePushFromBranchList(branch, repoPath) });
			}
			const forceNeeded = pushed.has(branch.name) && branch.ahead === 0;
			list.push({ id: 'undo', label: `Undo this commit (keep changes staged)${forceNeeded ? ' · force push needed after' : ''}`, icon: 'lucide:undo-2',
				tone: 'amber', disabled: !!more, title: more ?? undefined, run: () => void handleUndoHeadCommit(commit, branch, repoPath) });
		}
		return list;
	}

	interface RemoteRowHandlers {
		onSetActive: () => void;
		onEdit: () => void;
		onFetch: () => void;
		onRemove: () => void;
	}

	function remoteActions(remote: GitRemote, isActive: boolean, repoPath: string | undefined, handlers: RemoteRowHandlers): RowAction[] {
		const fetching = busyReason('isFetching', repoPath);
		const configuring = busyReason('isConfiguring', repoPath);
		const url = remote.fetchUrl || remote.pushUrl;
		const list: RowAction[] = [];
		if (!isActive) list.push({ id: 'activate', label: 'Set as active remote', icon: 'lucide:star', run: handlers.onSetActive });
		list.push({ id: 'edit', label: 'Edit remote', icon: 'lucide:pencil', run: handlers.onEdit });
		list.push({ id: 'fetch', label: 'Fetch', icon: 'lucide:refresh-cw', tone: 'blue', primary: true, busy: isOpOn('isFetching', remote.name, repoPath),
			disabled: !!fetching, title: fetching ?? undefined, run: handlers.onFetch });
		if (url) {
			list.push({ id: 'copy-url', label: 'Copy URL', icon: 'lucide:copy', menuOnly: true,
				run: () => void copyText(url).then((ok) => ok && showCopied('Link')) });
		}
		list.push({ id: 'remove', label: 'Disconnect', icon: 'lucide:unlink', tone: 'red', danger: true, disabled: !!configuring,
			title: configuring ?? undefined, run: handlers.onRemove });
		return list;
	}

	function remoteBranchActions(branch: GitBranch, remoteName: string, repoPath?: string): RowAction[] {
		const shortName = branch.name.substring(remoteName.length + 1);
		const branching = busyReason('isBranching', repoPath);
		const deleting = getGitOpTarget(watchScope, 'isBranching', repoPath)?.target === `${remoteName}/${shortName}`;
		return [
			{ id: 'checkout', label: 'Checkout locally', icon: 'lucide:arrow-right', primary: true, disabled: !!branching, title: branching ?? undefined,
				run: () => void checkoutRemoteBranch(branch.name, repoPath) },
			{ id: 'copy', label: 'Copy branch name', icon: 'lucide:copy', tone: 'blue', run: () => void copyBranchName(branch.name) },
			{ id: 'delete', label: 'Delete branch', icon: 'lucide:trash-2', tone: 'red', danger: true, busy: deleting, disabled: !!branching,
				title: branching ?? undefined, run: () => void handleDeleteRemoteBranch(remoteName, shortName, repoPath) }
		];
	}

	function tagActions(tag: GitTag, repoPath?: string): RowAction[] {
		const tagging = busyReason('isTagging', repoPath);
		return [
			{ id: 'push', label: 'Push tag to remote', icon: 'lucide:arrow-up-from-line', tone: 'blue', primary: true, disabled: !!tagging,
				title: tagging ?? undefined, run: () => void handlePushTag(tag.name, repoPath) },
			{ id: 'copy-name', label: 'Copy tag name', icon: 'lucide:copy', menuOnly: true,
				run: () => void copyText(tag.name).then((ok) => ok && showCopied('Tag')) },
			{ id: 'copy-hash', label: 'Copy commit hash', icon: 'lucide:hash', menuOnly: true, run: () => void copyCommitHash(tag.hash) },
			{ id: 'delete', label: 'Delete tag', icon: 'lucide:trash-2', tone: 'red', danger: true, disabled: !!tagging,
				title: tagging ?? undefined, run: () => void handleDeleteTag(tag.name, repoPath) }
		];
	}

	function stashActions(entry: StashEntryExtended): RowAction[] {
		const stashing = busyReason('isStashing', entry.repoPath);
		return [
			{ id: 'pop', label: 'Pop — apply and remove', icon: 'lucide:archive-restore', tone: 'emerald', primary: true, disabled: !!stashing,
				title: stashing ?? undefined, run: () => handleStashPop(entry) },
			{ id: 'apply', label: 'Apply — keep in the list', icon: 'lucide:copy-plus', disabled: !!stashing, title: stashing ?? undefined,
				run: () => void handleStashRestore(entry, 'apply') },
			{ id: 'drop', label: 'Drop', icon: 'lucide:trash-2', tone: 'red', danger: true, disabled: !!stashing, title: stashing ?? undefined,
				run: () => void handleStashDrop(entry) }
		];
	}

	// ============================
	// Lifecycle
	// ============================

	$effect(() => {
		if (hasActiveProject && projectId) {
			const scope = watchScope;
			const prevScope = untrack(() => lastGitScope);
			if (scope !== prevScope) {
				untrack(() => {
					lastProjectId = projectId;
					lastGitScope = scope;

					// Heavy data (open diffs, history) is always re-fetched lazily.
					resetAllViewTabs();
					// Drop the outgoing project's git state. `isRepo`/`gitStatus` used
					// to persist across the switch, which the barrier hid; now that the
					// panel is revealed before its data lands, stale changes from the
					// previous project would be visible (and stageable).
					statusLoaded = false;
					isRepo = false;
					gitStatus = { staged: [], unstaged: [], untracked: [], conflicted: [] };
					branchInfo = null;
					commits = [];
					staleSections = new Set();
					logSkip = 0;
					logHasMore = false;
					logTotal = 0;
					logLoadFailed = false;
					// History filters are per-project: a branch name carried into the
					// next project doesn't resolve there, so `git:log` fails and its
					// History view stays empty for the rest of the session.
					resetHistoryFilters();
					selectedCommit = null;
					expandedContributors = new Set();
					contributorVisible = {};
					contributorCommitsCache = {};
					contributorTotal = 0;
					expandedBranchCommits = new Set();
					branchCommitFileState = {};
					// Sub-repo and expanded-branch data is keyed by path or branch
					// name, not by project, so leaving it behind let one project's
					// commit lists and remotes render under the next project's repos.
					expandedBranches = new Set();
					branchCommitState = {};
					nestedCommits = {};
					nestedLogSkip = {};
					nestedLogHasMore = {};
					nestedRemotesList = {};
					cancelBranchSelection();
					branchDeleteModalOpen = false;
					branchDeleteRepoPath = undefined;
					branchDeleteItems = [];
					nestedBranchesSubTabs = {};
					nestedBranchSelectionModes = {};
					nestedSelectedBranchNames = {};
					nestedSelectedRemoteBranches = {};
					expandedStashes = new Set();
					stashFileState = {};
					conflictFiles = [];

					// Restore this project's view. Persistence of the LEAVING project
					// is handled by the workspace coordinator (snapshot provider +
					// flush-before-switch), so we ONLY restore here — never save the
					// already-cleared draft (that previously clobbered it).
					const restored = loadGitUiState(watchScope);
					if (restored) {
						activeView = restored.activeView;
						leftPanelWidth = restored.leftPanelWidth;
						selectedRemote = restored.selectedRemote;
						pendingSelectedCommitHash = restored.selectedCommitHash;
						pendingActiveDiff = restored.activeDiff;
						nestedReposHeight = restored.nestedReposHeight ?? 300;
						nestedReposHeights = restored.nestedReposHeights ?? {};
					} else {
						activeView = 'changes';
						selectedRemote = 'origin';
						pendingSelectedCommitHash = null;
						pendingActiveDiff = null;
					}

					// Seed the per-project commit draft from the server slice only on
					// first activation this session — afterwards the in-session store is
					// authoritative, so an in-flight AI generation's result (which
					// writes straight to that project's draft) is never clobbered by a
					// stale restore. Mirror the resolved draft into the live commit box.
					if (!hasCommitDraft(watchScope)) setCommitDraft(watchScope, restored?.commitMessage ?? '');
					gitDraft.commitMessage = getCommitDraft(watchScope);

					// Once git status is loaded (isRepo known), re-open the restored
					// diff tab and load the data behind the restored view. We do this
					// explicitly rather than leaning solely on the reactive view
					// effects, which can miss the isRepo flip during a busy switch and
					// leave History stuck on "No commits yet".
					loadAll(true).then(() => {
						if (!isRepo) return;
						reopenPendingChangesDiff();
						if (activeView === 'log' && commits.length === 0) loadLog(true);
					});
				});
			}
		}
	});

	// Expose live git view state to the workspace coordinator for server saves.
	$effect(() => {
		const provider = (): GitUiState => ({
			activeView,
			leftPanelWidth,
			selectedRemote,
			commitMessage: getCommitDraft(watchScope),
			selectedCommitHash: selectedCommit?.hash ?? null,
			activeDiff: activeTab
				? {
					section: activeTab.section,
					filePath: activeTab.filePath,
					commitHash: activeTab.commitHash,
					scrollTop: activeDiffScrollTop()
				}
				: null,
			nestedReposHeight,
			nestedReposHeights: $state.snapshot(nestedReposHeights)
		});
		setGitSnapshotProvider(provider);
		return () => {
			// Persist the live view into the in-session cache before detaching, so a
			// panel swap (which unmounts this component) restores the active tab/diff
			// on remount rather than resetting to the activation-time slice.
			captureActiveGitUiState();
			setGitSnapshotProvider(null);
		};
	});

	// Load the log when History is shown, and re-load it whenever a git event
	// invalidated it while the view was hidden — so the tab can never present a
	// cached-but-outdated list.
	$effect(() => {
		if (activeView === 'log' && isRepo) {
			untrack(() => {
				if (commits.length === 0 || isGitSectionStale('log')) void refreshAllLogs();
			});
		}
	});

	// Refresh the branch list (and any expanded branch's commits) on the way in
	$effect(() => {
		if (activeView === 'branches' && isRepo) {
			untrack(async () => {
				clearGitSectionStale('branches');
				await loadBranches();
				await refreshExpandedBranchCommits();
			});
		}
	});

	// Refresh the active More sub-tab's data when shown
	$effect(() => {
		if (activeView !== 'more' || !isRepo) return;
		const sub = moreSubTab;
		untrack(async () => {
			if (sub === 'tags') {
				clearGitSectionStale('tags');
				await loadTags();
			} else if (sub === 'stash') {
				clearGitSectionStale('stash');
				await loadStash();
				await refreshExpandedStashFiles();
			} else if (sub === 'contributors') {
				clearGitSectionStale('contributors');
				await loadContributors();
			}
		});
	});

	// Sync view mode on column mode change
	let prevTwoColumnMode = $state<boolean | null>(null);
	$effect(() => {
		if (prevTwoColumnMode !== null && prevTwoColumnMode !== isTwoColumnMode) {
			if (!isTwoColumnMode) {
				if (activeTabId && openTabs.length > 0) {
					viewMode = 'diff';
				} else {
					viewMode = 'list';
				}
			}
		}
		prevTwoColumnMode = isTwoColumnMode;
	});

	// Keep the project watched while this panel is mounted. Routed through the
	// shared client-side ref-count so watch/unwatch stays balanced with the
	// Files dock (both share one connection); releasing here only stops the
	// watcher if no other panel still holds it.
	$effect(() => {
		const path = projectState.currentProject?.path;
		if (hasActiveProject && projectId && path) {
			const release = acquireFileWatch(path);
			return release;
		}
	});

	// Debounce timer for file/git change events
	let changeDebounce: ReturnType<typeof setTimeout> | null = null;
	// Whether the pending refresh must also re-read the slow, rarely-changing
	// data (stash/tags/contributors/log) — set by `git:changed` only.
	let pendingFullRefresh = false;

	/**
	 * Shared, debounced refresh for both file changes and git state changes.
	 *
	 * Everything funnels through one timer on purpose: `git:changed` used to fire
	 * six unbounded loads of its own on top of this one, so a burst of git
	 * activity spawned dozens of overlapping git processes — which is exactly when
	 * the panel felt slowest.
	 *
	 * A full refresh marks every section stale, then re-reads what is on screen
	 * and leaves the rest to be re-read when its view is opened. That split keeps
	 * the cost bounded while still guaranteeing that no tab — including the
	 * derived views nested under it, like an expanded branch's commits or an open
	 * commit's file list — can show data older than the last git event.
	 */
	function scheduleGitRefresh(full = false) {
		pendingFullRefresh ||= full;
		if (full) markGitSectionsStale();
		if (changeDebounce) clearTimeout(changeDebounce);
		changeDebounce = setTimeout(async () => {
			changeDebounce = null;
			const isFull = pendingFullRefresh;
			pendingFullRefresh = false;

			// Refresh git status and branches (branch switch also modifies working tree)
			const previousBranch = branchInfo?.current;
			clearGitSectionStale('status', 'branches');
			await Promise.all([loadStatus({ force: false }), loadBranches()]);

			// A branch switch can change the remote set; so can an out-of-band git
			// operation. Either way, re-read it at most once.
			if (isFull || branchInfo?.current !== previousBranch) {
				clearGitSectionStale('remotes');
				await loadRemotes();
				await refreshNestedRemotes();
			}

			if (isFull) {
				// Keep the Stash/Tags badge counts live when git changes out-of-band
				// (e.g. `git stash` / `git tag` run from the terminal). These feed
				// badges that are visible from every tab, so they are never deferred.
				clearGitSectionStale('stash', 'tags', 'contributors');
				await Promise.all([loadStash(), loadTags(), loadContributors()]);
				await refreshExpandedStashFiles();

				// Refresh the log if History was ever visited; when it is not the
				// active view this only marks it stale for the next visit.
				if (commits.length > 0) await refreshAllLogs();

				// Views nested inside the active one. Each of these was previously
				// fetched once and never revisited, so they outlived every change.
				if (activeView === 'branches') await refreshExpandedBranchCommits();
				if (selectedCommit) await refreshSelectedCommit();

				// An external merge or rebase can raise (or resolve) conflicts while
				// the resolver is open on screen — and can start or finish an
				// operation the banner is describing.
				await loadOperationState();
				if (conflictFiles.length > 0 || branchInfo?.operation || operationState?.operation) {
					clearGitSectionStale('conflicts');
					await loadConflicts();
				}
			}

			// Refresh the active diff tab if currently viewing one. The file may
			// have moved between staged/unstaged/untracked since the last view —
			// migrate the section so we don't render an empty diff.
			if (activeTab && !activeTab.isLoading && activeTab.section !== 'commit') {
				await migrateActiveTabAfterStatusChange(activeTab.filePath);
			}
		}, 400);
	}

	// Subscribe to file change events (working tree changes)
	$effect(() => {
		if (!hasActiveProject || !projectId) return;

		const unsub = ws.on('files:changed', (payload: any) => {
			if (payload.projectId !== watchScope) return;
			// An empty change list carries no information; refreshing on it just
			// churns git and the open diff for nothing.
			if (payload.changes.length === 0) return;
			noteGitStatusChange();
			scheduleGitRefresh();
		});

		// The watcher was rebuilt and may have missed events. Reconcile everything:
		// what was missed is by definition unknown, so no section can be trusted.
		const unsubResync = ws.on('files:resync', (payload: any) => {
			if (payload.projectId !== watchScope) return;
			noteGitStatusChange();
			scheduleGitRefresh(true);
		});

		return () => {
			unsub();
			unsubResync();
			if (changeDebounce) {
				clearTimeout(changeDebounce);
				changeDebounce = null;
			}
		};
	});

	// Subscribe to git state change events (external git add, commit, branch switch, etc.)
	//
	// Deliberately NOT gated on `isRepo`: a project that was not a repository
	// when the panel loaded becomes one the moment `git init` or `git clone` runs
	// in a terminal, and the gate is what pinned the panel on "Not a git
	// repository" until the user switched projects and back.
	// The shared operation lock: every client's running git operations, so a
	// pull started anywhere — another tab, another device, this panel before a
	// remount — spins every button that can see it. The snapshot covers what the
	// event stream missed while the socket was down or no panel was listening.
	$effect(() => {
		const pid = projectId;
		const scope = watchScope;
		if (!pid || !scope) return;
		void syncGitOpStates(pid, scope);
		return initGitOpSync(() => void syncGitOpStates(pid, scope));
	});

	$effect(() => {
		if (!hasActiveProject || !projectId) return;

		const unsub = ws.on('git:changed', (payload: any) => {
			if (payload.projectId !== watchScope) return;
			// Full refresh: index/HEAD/refs moved, so branches, remotes, stash, tags,
			// contributors and the log can all be stale.
			noteGitStatusChange();
			scheduleGitRefresh(true);
		});

		return () => unsub();
	});

	/**
	 * Revalidate after a gap in which events could not reach us.
	 *
	 * Two gaps exist and neither produces an event of its own. While the
	 * WebSocket is down — a sleeping laptop, a network blip, a server restart,
	 * a remote device — every `git:changed` is delivered to nobody and is gone
	 * for good. And while the page is hidden, browsers throttle timers and
	 * handlers, so what does arrive may be coalesced away.
	 *
	 * Both are answered the same way: on reconnect, and on becoming visible
	 * again, treat every section as stale and re-read the active view. This is
	 * the reason the panel needs no polling — the only moments it can fall
	 * behind are moments it is told about.
	 */
	$effect(() => {
		if (!hasActiveProject || !projectId) return;

		// Regaining focus is a frequent, cheap event (every alt-tab), and a full
		// refresh spawns several git processes. Throttle it: anything the throttle
		// swallows is at most a few seconds behind, and a real change during that
		// window still arrives as its own `git:changed`.
		const REVALIDATE_MIN_INTERVAL_MS = 5000;
		let lastRevalidateAt = 0;

		const revalidate = () => {
			const now = Date.now();
			if (now - lastRevalidateAt < REVALIDATE_MIN_INTERVAL_MS) return;
			lastRevalidateAt = now;
			noteGitStatusChange();
			scheduleGitRefresh(true);
		};

		// A reconnect always revalidates: the gap it closes is unbounded, and a
		// throttle would be measuring the wrong thing.
		const unsubReconnect = onWsReconnect(() => {
			lastRevalidateAt = Date.now();
			noteGitStatusChange();
			scheduleGitRefresh(true);
		});

		const onBecameVisible = () => {
			if (document.visibilityState === 'visible') revalidate();
		};
		document.addEventListener('visibilitychange', onBecameVisible);
		window.addEventListener('focus', revalidate);

		return () => {
			unsubReconnect();
			document.removeEventListener('visibilitychange', onBecameVisible);
			window.removeEventListener('focus', revalidate);
		};
	});

	function startColumnResize(e: MouseEvent) {
		isResizing = true;
		const startX = e.clientX;
		const startWidth = leftPanelWidth;

		function onMouseMove(e: MouseEvent) {
			const delta = e.clientX - startX;
			leftPanelWidth = Math.max(120, Math.min(startWidth + delta, containerWidth - 120));
		}

		function onMouseUp() {
			isResizing = false;
			window.removeEventListener('mousemove', onMouseMove);
			window.removeEventListener('mouseup', onMouseUp);
		}

		window.addEventListener('mousemove', onMouseMove);
		window.addEventListener('mouseup', onMouseUp);
	}

	// Monitor container width
	onMount(() => {
		let resizeObserver: ResizeObserver | null = null;
		if (containerRef && typeof ResizeObserver !== 'undefined') {
			resizeObserver = new ResizeObserver((entries) => {
				for (const entry of entries) {
					containerWidth = entry.contentRect.width;
				}
			});
			resizeObserver.observe(containerRef);
		}

		return () => {
			resizeObserver?.disconnect();
		};
	});

	// Combined unstaged + untracked
	const allChanges = $derived([...gitStatus.unstaged, ...gitStatus.untracked]);

	// Nested repo path prefixes — used to separate main-repo files from subrepo files
	const nestedRepoPrefixes = $derived(
		(branchInfo?.nested ?? []).map(n => n.relPath + '/')
	);

	/** Prefix of the innermost sub-repo a file is in; '' for the main repo. */
	function owningRepoPrefix(filePath: string): string {
		let owner = '';
		for (const prefix of nestedRepoPrefixes) {
			if (prefix.length > owner.length && filePath.startsWith(prefix)) owner = prefix;
		}
		return owner;
	}

	function isNestedFile(filePath: string): boolean {
		return owningRepoPrefix(filePath) !== '';
	}

	// Main-repo only (excludes nested subrepo files)
	const mainStagedFiles = $derived(gitStatus.staged.filter(f => !isNestedFile(f.path)));
	const mainAllChanges = $derived(allChanges.filter(f => !isNestedFile(f.path)));
	const mainConflictedFiles = $derived(gitStatus.conflicted.filter(f => !isNestedFile(f.path)));

	// Per nested repo files (filtered by their relPath prefix, paths stripped of prefix)
	function nestedRepoFiles(relPath: string, files: GitFileChange[]): GitFileChange[] {
		const prefix = relPath + '/';
		return files.filter(f => owningRepoPrefix(f.path) === prefix);
	}

	// Total changes count
	const totalChanges = $derived(
		gitStatus.staged.length + allChanges.length + gitStatus.conflicted.length
	);

	// View tabs config for tab bar
	const viewTabs = $derived([
		{ id: 'changes' as const, label: 'Changes', icon: 'lucide:file-pen' as IconName, badge: totalChanges > 0 ? totalChanges : null },
		{ id: 'log' as const, label: 'History', icon: 'lucide:history' as IconName, badge: null },
		{ id: 'branches' as const, label: 'Branches', icon: 'lucide:git-branch' as IconName, badge: branchInfo?.local.length ? branchInfo.local.length : null },
		// Named after the service the remote lives on, and only there when it
		// lives on one — a repository with no remote gets the Publish card in
		// Changes instead of an empty tab.
		...(gitHostingStore.provider
			? [{
				id: 'host' as const,
				label: gitHostingStore.providerName ?? 'Remote',
				icon: 'lucide:git-pull-request' as IconName,
				badge: gitHostingStore.hasItems && hostItemsStore.forYouCount > 0 ? hostItemsStore.forYouCount : null
			}]
			: [])
	]);

	// ============================
	// Hosting — GitHub, GitLab, Gitea, Bitbucket
	// ============================

	onMount(() => initGitHostingEvents());

	// Re-settle the repository whenever the project under us changes.
	$effect(() => {
		if (!projectId || !isRepo) return;
		untrack(() => void gitHostingStore.load({ fresh: true }));
	});

	// A restored "host" view on a repository that no longer has a hosted remote.
	$effect(() => {
		if (activeView === 'host' && gitHostingStore.context && !gitHostingStore.isLoading && !gitHostingStore.provider) {
			untrack(() => switchToView('changes'));
		}
	});

	// Branch badges and the current branch's CI, once an account can answer.
	$effect(() => {
		if (!gitHostingStore.hasItems) return;
		untrack(() => void gitHostingStore.loadBranchPrs());
	});
	$effect(() => {
		const branch = branchInfo?.current ?? null;
		if (!gitHostingStore.hasItems || !branch) return;
		untrack(() => void gitHostingStore.loadCurrentChecks(branch));
	});

	// CI dots for the commits History is showing.
	$effect(() => {
		if (activeView !== 'log' || !gitHostingStore.repo?.home.accountId) return;
		const shas = filteredCommits.slice(0, 40).map((commit) => commit.hash);
		untrack(() => void gitHostingStore.loadCi(shas));
	});

	// The command palette's hosting commands land here. Each intent is a
	// counter, so the effect only acts on a change, never on mount.
	let seenIntents = { ...gitHostingStore.intents };
	$effect(() => {
		const intents = gitHostingStore.intents;
		untrack(() => {
			if (intents.publish !== seenIntents.publish) {
				if (gitHostingStore.publishAccounts.length > 0) showPublishModal = true;
				else openHostConnect({ onConnected: () => (showPublishModal = true) });
			}
			if (intents['open-pr'] !== seenIntents['open-pr']) {
				const pr = branchInfo?.current ? gitHostingStore.branchPrs[branchInfo.current] : undefined;
				if (pr) openHostItem(pr);
				else openCreatePullRequest();
			}
			if (intents['show-host'] !== seenIntents['show-host'] && gitHostingStore.provider) {
				switchToView('host');
				if (!isTwoColumnMode) viewMode = 'list';
			}
			seenIntents = { ...intents };
		});
	});

	/** The service's own page for a commit, from the hosting links when there are some. */
	function remoteCommitUrl(hash: string, repoPath?: string): string | null {
		if (repoPath) return buildRemoteCommitUrl(hash, repoPath);
		return gitHostingStore.link('commit', { sha: hash }) ?? buildRemoteCommitUrl(hash);
	}

	/** The active diff tab's file on the service, at the branch or commit it shows. */
	const activeTabWebUrl = $derived.by(() => {
		const tab = activeTab;
		if (!tab?.filePath || nestedRepoPathFor(tab.filePath)) return null;
		const ref = tab.commitHash ?? branchInfo?.current;
		if (!ref) return null;
		// A working-tree file only exists on the service once its branch is pushed.
		if (!tab.commitHash && !headIsPushed()) return null;
		return gitHostingStore.link('file', { ref, path: tab.filePath });
	});

	/** Open an item in the host view, from anywhere in the panel. */
	function openHostItem(item: import('$shared/types/git-hosting').HostItem) {
		if (!gitHostingStore.hasItems) return;
		hostItemsStore.activate();
		switchToView('host');
		void hostItemsStore.select(item);
		if (!isTwoColumnMode) viewMode = 'diff';
	}

	function openCreatePullRequest() {
		if (!gitHostingStore.hasItems) return;
		prComposerOpen = true;
	}

	async function handlePublished() {
		await Promise.all([loadRemotes(), loadBranches(), loadPushTarget(), loadStatus()]);
		await gitHostingStore.load({ fresh: true });
	}

	async function addRemoteFromPicker(name: string, url: string) {
		await runGitOp(watchScope, 'isConfiguring', async () => {
			await ws.http('git:add-remote', { projectId, name, url });
			showSuccess('Remote added', `${name} → ${url}`);
			await Promise.all([loadBranches(), loadRemotes()]);
		});
	}

	/**
	 * Whether a push failure reads as "you may not write here" — the one
	 * failure a fork fixes. Matched on what the services actually print.
	 */
	function isPermissionRefusal(message: string): boolean {
		return /permission to .* denied|requested url returned error: 403|you are not allowed to push|access denied|not authorized to push|403 forbidden|write access to repository not granted/i.test(message);
	}

	/** After a refused push, check with the service and offer a fork when that is the fix. */
	async function offerForkIfRefused(message: string, remote: string) {
		if (!isPermissionRefusal(message) || !projectId) return;
		try {
			const check = await ws.http('git-hosting:can-push', { projectId, remote });
			if (check.canPush !== false || !check.accountId || !check.repo) return;
			const account = gitHostingStore.accounts.find((entry) => entry.accountId === check.accountId);
			forkOffer = {
				accountId: check.accountId,
				remote,
				repoName: check.repo.fullName,
				login: account?.login ?? null,
				hasUpstream: remotes.some((entry) => entry.name === 'upstream')
			};
		} catch (err) {
			debug.warn('git', 'Could not check push permission:', err);
		}
	}

	// Exported panel actions for PanelHeader
	export const panelActions = {
		init: handleInit,
		openBranches: (sub: 'local' | 'remote') => { setBranchesSubTab(sub); switchToView('branches'); },
		getBranchInfo: () => branchInfo,
		getIsRepo: () => isRepo,
		setViewMode: (mode: 'list' | 'diff') => {
			if (!isTwoColumnMode) viewMode = mode;
		},
		getViewMode: () => viewMode,
		canShowDiff: () => openTabs.length > 0,
		getOpenFile: () => {
			if (activeView === 'host' || !activeTab) return null;
			const path = activeTab.filePath;
			return { name: path.split('/').pop() ?? path, folder: folderOf(path) };
		},
		isTwoColumnMode: () => isTwoColumnMode
	};
</script>

<!-- Nested repo branch row snippet (mirrors main branch row) -->
{#snippet nestedRepoBranchRow(nested: GitNestedRepoInfo, branch: GitBranch, isSelecting: boolean, isSelected: boolean)}
	{@const upstreamName = getBranchUpstreamLabel(branch)}
	{@const branchKey = branchCommitStateKey(branch.name, nested.path)}
	{@const isExpanded = expandedBranches.has(branchKey)}
	{@const commitState = branchCommitState[branchKey]}
	{@const branchRelativeDate = formatRelativeTime(branch.lastCommitDate)}
	{@const nestedPushed = nestedPushedBranchNames(nested)}
	<div>
		<div
			class="group flex items-center gap-1.5 pl-1.5 pr-2.5 py-1.5 rounded-md transition-colors border cursor-pointer select-none {isSelecting && !branch.isCurrent && isSelected ? 'bg-violet-500/10 border-violet-500/20 text-violet-700 dark:text-violet-300' : branch.isCurrent && !isSelecting ? 'bg-violet-500/10 border-violet-500/20 text-violet-700 dark:text-violet-300' : 'border-transparent hover:bg-slate-100 dark:hover:bg-slate-800/60 text-slate-700 dark:text-slate-300'}"
			role="button"
			tabindex="0"
			aria-pressed={isSelecting && !branch.isCurrent ? isSelected : undefined}
			onclick={() => isSelecting && !branch.isCurrent ? toggleNestedSelectedBranch(nested.relPath, branch.name) : toggleBranchExpanded(branch.name, nested.path)}
			oncontextmenu={(e) => rowContextMenu(e, localBranchActions(branch, nested), branch.name)}
			onkeydown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); isSelecting && !branch.isCurrent ? toggleNestedSelectedBranch(nested.relPath, branch.name) : toggleBranchExpanded(branch.name, nested.path); } }}
		>
			{#if isSelecting && !branch.isCurrent}
				<input type="checkbox" checked={isSelected} onclick={(event) => event.stopPropagation()} onchange={() => toggleNestedSelectedBranch(nested.relPath, branch.name)} onkeydown={(event) => event.stopPropagation()} aria-label="Select branch {branch.name}" />
			{:else}
				<Icon name={isExpanded ? 'lucide:chevron-down' : 'lucide:chevron-right'} class="w-3.5 h-3.5 shrink-0 {branch.isCurrent ? 'text-violet-500' : 'text-slate-400'}" />
			{/if}
			<div class="flex-1 min-w-0 flex flex-col justify-center overflow-hidden">
				<span class="text-sm text-slate-900 dark:text-slate-100 leading-tight truncate" title={branch.name}>{branch.name}</span>
				<div class="flex min-w-0 items-center gap-1.5 mt-0.5 text-xs text-slate-500 leading-tight">
					{#if branch.ahead > 0}<span class="shrink-0" title="{branch.ahead} ahead">↑{branch.ahead}</span>{/if}
					{#if branch.behind > 0}<span class="shrink-0" title="{branch.behind} behind">↓{branch.behind}</span>{/if}
					{#if branch.lastCommit}<span class="shrink-0">{branch.lastCommit}</span>{/if}
					{#if branchRelativeDate}<span class="shrink-0 whitespace-nowrap">·&nbsp;{branchRelativeDate}</span>{/if}
					{#if upstreamName}<span class="min-w-0 truncate text-slate-400" title="Tracks {branch.upstream}">·&nbsp;{upstreamName}</span>{/if}
				</div>
			</div>
			{#if !isSelecting || branch.isCurrent}<RowActions actions={localBranchActions(branch, nested)} title={branch.name} />{/if}
		</div>
		{#if isExpanded}
			<div class="ml-5 mt-0.5 mb-1 border-l border-slate-200 dark:border-slate-700 pl-2 space-y-0.5">
				{#if commitState?.isLoading && commitState.commits.length === 0}
					<div class="flex items-center gap-2 py-2 text-xs text-slate-400"><div class="w-3 h-3 border border-slate-400 border-t-transparent rounded-full animate-spin"></div><span>Loading commits...</span></div>
				{:else if !commitState || commitState.commits.length === 0}
					<div class="py-2 text-xs text-slate-400">No commits</div>
				{:else}
					{#each commitState.commits as commit, i (commit.hash)}
						{@const commitExpanded = expandedBranchCommits.has(commit.hash)}
						{@const filesState = branchCommitFileState[commit.hash]}
						{@const commitRelativeDate = formatRelativeTime(commit.date)}
						<div>
							<div
								class="group/commit flex items-center gap-1.5 w-full px-2 py-1.5 rounded-md hover:bg-slate-100 dark:hover:bg-slate-800/60 transition-colors cursor-pointer"
								role="button"
								tabindex="0"
								onclick={() => toggleBranchCommitExpanded(commit.hash, nested.path)}
								oncontextmenu={(e) => rowContextMenu(e, branchCommitActions(commit, i, branch, nested), commit.message)}
								onkeydown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleBranchCommitExpanded(commit.hash, nested.path); } }}
							>
								<Icon name={commitExpanded ? 'lucide:chevron-down' : 'lucide:chevron-right'} class="w-3 h-3 shrink-0 text-slate-400" />
								<div class="flex-1 min-w-0 flex flex-col justify-center overflow-hidden">
									<div class="flex min-w-0 items-center gap-2">
										<span class="flex-1 min-w-0 text-sm text-slate-700 dark:text-slate-300 leading-tight truncate" title={commit.message}>{commit.message}</span>
									</div>
									<div class="flex min-w-0 items-center gap-1.5 mt-0.5">
										<button type="button" class="font-mono text-xs text-violet-600 dark:text-violet-400 hover:text-violet-800 dark:hover:text-violet-300 bg-transparent border-none cursor-pointer p-0 shrink-0 transition-colors" onclick={(e) => copyCommitHash(commit.hash, e)} title="Copy commit hash">{commit.hashShort}</button>
										{#if commitRelativeDate}<span class="text-3xs text-slate-400 shrink-0 whitespace-nowrap">{commitRelativeDate}</span>{/if}
										{#if commit.author}<span class="flex-1 min-w-0 text-xs text-slate-500 truncate">{commit.author}</span>{/if}
									</div>
								</div>
								<RowActions actions={branchCommitActions(commit, i, branch, nested)} title={commit.message} />
							</div>
							{#if commitExpanded}
								<div class="ml-5 mb-1 border-l border-slate-200 dark:border-slate-700 pl-2 space-y-0.5">
									{#if filesState?.isLoading && filesState.files.length === 0}
										<div class="flex items-center gap-2 py-1.5 text-xs text-slate-400"><div class="w-3 h-3 border border-slate-400 border-t-transparent rounded-full animate-spin"></div><span>Loading files...</span></div>
									{:else if !filesState || filesState.files.length === 0}
										<div class="py-1.5 text-xs text-slate-400">No files</div>
									{:else}
										{#each filesState.files as file (`${commit.hash}:${file.oldPath}:${file.newPath}`)}
											{@const filePath = file.newPath || file.oldPath}
											{@const fileParts = splitPath(filePath)}
											<button type="button" class="group/file flex items-center gap-2 w-full px-2 py-1.5 rounded-md text-left hover:bg-slate-100 dark:hover:bg-slate-800/60 transition-colors bg-transparent border-none cursor-pointer" onclick={() => viewCommitFileDiff(file, 0, commit.hash)} title={filePath}><Icon name={getFileIcon(fileParts.fileName) as IconName} class="w-4 h-4 shrink-0" /><PathLabel path={filePath} nameClass="text-slate-600 dark:text-slate-300" /><span class="w-4 text-center text-sm font-bold {getGitStatusColor(file.status)} shrink-0">{getGitStatusLabel(file.status)}</span></button>
											{/each}
										{/if}
									</div>
								{/if}
							</div>
						{/each}
						{#if commitState.hasMore}<button type="button" class="flex items-center justify-center gap-2 w-full px-2 py-1.5 text-xs rounded-md text-slate-500 hover:text-violet-500 hover:bg-slate-100 dark:hover:bg-slate-800/60 transition-colors bg-transparent border-none cursor-pointer disabled:opacity-50" onclick={() => loadBranchCommits(branch.name, false, nested.path)} disabled={commitState.isLoading}>{#if commitState.isLoading}<div class="w-3 h-3 border border-slate-400 border-t-transparent rounded-full animate-spin"></div>{/if}<span>Load more</span></button>{/if}
				{/if}
			</div>
		{/if}
	</div>
{/snippet}

<!-- Nested changes block snippet (for Changes view) -->
{#snippet nestedChangesBlock(nested: GitNestedRepoInfo)}
	{@const prefix = nested.relPath + '/'}
	{@const nestedStaged = nestedRepoFiles(nested.relPath, gitStatus.staged)}
	{@const nestedAllChanges = nestedRepoFiles(nested.relPath, allChanges)}
	{@const nestedConflicted = nestedRepoFiles(nested.relPath, gitStatus.conflicted)}
	{@const nestedTotalChanges = nestedStaged.length + nestedAllChanges.length + nestedConflicted.length}
	{@const isCollapsed = nestedReposCollapsed[nested.relPath] !== undefined
		? nestedReposCollapsed[nested.relPath]
		: true}
	{@const defaultHeight = (branchInfo?.nested && branchInfo.nested.length === 1) ? 'auto' : '260px'}
	{@const currentHeight = isCollapsed ? 'auto' : (nestedReposHeights[nested.relPath] ? `${nestedReposHeights[nested.relPath]}px` : defaultHeight)}
	<div
		class="relative flex flex-col min-h-0 bg-slate-50 dark:bg-slate-900 select-none border-t border-slate-200/60 dark:border-slate-800/60"
		class:flex-none={isCollapsed || currentHeight !== 'auto'}
		class:flex-auto={!isCollapsed && currentHeight === 'auto'}
		style="height: {currentHeight}"
	>
		<!-- Header -->
		<div
			class="flex items-center gap-2 px-2 py-1.5 flex-shrink-0 cursor-pointer hover:bg-slate-100/50 dark:hover:bg-slate-800/30 transition-colors"
			role="button"
			tabindex="0"
			onclick={() => toggleNestedRepoCollapsed(nested.relPath)}
			onkeydown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleNestedRepoCollapsed(nested.relPath); } }}
		>
			<Icon name={isCollapsed ? "lucide:chevron-right" : "lucide:chevron-down"} class="w-4 h-4 text-slate-400 shrink-0" />
			<Icon name="lucide:folder-git-2" class="w-4 h-4 text-slate-400 shrink-0" />
			<div class="flex-1 min-w-0 flex flex-col justify-center overflow-hidden select-none">
				<div class="flex items-center gap-2 min-w-0">
					<span class="text-sm font-medium text-slate-900 dark:text-slate-100 truncate" title={nested.relPath}>{nested.relPath}</span>
					{#if nested.isSubmodule}<span class="shrink-0 text-3xs font-medium px-1.5 py-0.5 rounded bg-blue-500/15 text-blue-600 dark:text-blue-400">submodule</span>{/if}
					{#if nestedTotalChanges > 0}<span class="shrink-0 min-w-4 h-4 px-1 rounded-full bg-violet-500/15 text-violet-600 dark:text-violet-400 text-3xs font-semibold flex items-center justify-center">{nestedTotalChanges}</span>{/if}
				</div>
				{#if nested.error}<span class="text-xs text-red-500 truncate" title={nested.error}>{nested.error}</span>{/if}
			</div>
		</div>

		{#if nested.canJoinParent}
			{@const joinBlocked = busyReason('isConfiguring', nested.path)}
			<div class="mx-2 mb-2 flex flex-wrap items-center gap-2 px-2.5 py-2 rounded-lg bg-amber-500/10 text-xs text-amber-800 dark:text-amber-300 flex-shrink-0">
				<span class="flex-1 min-w-40">This folder has its own git repository with no commits, so its files are not saved with the project.</span>
				<button
					type="button"
					class="shrink-0 px-2.5 py-1.5 pointer-coarse:py-2.5 rounded-md font-medium border-none bg-amber-500/20 hover:bg-amber-500/30 text-amber-900 dark:text-amber-200 transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
					onclick={() => joinParentRepo(nested)}
					disabled={!!joinBlocked}
					title={joinBlocked ?? undefined}
				>Make part of this project</button>
			</div>
		{/if}

		{#if !isCollapsed}
			<!-- Drag handle -->
			<div
				class="group absolute top-0 left-0 right-0 h-1.5 -translate-y-1/2 cursor-ns-resize border-none bg-transparent p-0 z-10"
				role="separator"
				aria-orientation="horizontal"
				onmousedown={(e) => startNestedChangesResize(e, nested.relPath)}
				title="Drag to resize nested repo"
			>
				<span
					class="absolute left-0 right-0 top-1/2 h-px -translate-y-1/2 bg-slate-200 dark:bg-slate-700 transition-colors duration-150 group-hover:bg-violet-400"
					style:background-color={isNestedRepoResizing[nested.relPath] ? '#A683FF' : undefined}
				></span>
			</div>
			<!-- Nested repo changes content -->
			{#if !nested.error}
				{#if nestedOperations[nested.relPath]}
					<!-- A sub-repo can be mid-rebase while the outer tree is clean, so
						it gets its own banner rather than borrowing the outer one. -->
					<div class="pt-2">
						<GitOperationBanner
							state={nestedOperations[nested.relPath]}
							busy={!!busyReason('isResolving', nested.path)}
							repoLabel={nested.relPath}
							onContinue={() => void runOperationAction('continue', nested.path)}
							onSkip={() => void runOperationAction('skip', nested.path)}
							onAbort={() =>
								confirmAbortOperation(nestedOperations[nested.relPath], nested.path)}
							onResolve={nestedConflicted.length > 0
								? () => openConflictResolver(nestedConflicted[0].path)
								: undefined}
						/>
					</div>
				{/if}
				<!-- Nested commit form -->
				<CommitForm
					stagedCount={nestedStaged.length}
					isCommitting={getGitOps(watchScope, nested.path).isCommitting}
					onCommit={(msg) => handleCommit(msg, nested.path)}
					hasRemotes={nestedRemoteNames(nested).length > 0}
					selectedRemote={getNestedSelectedRemote(nested)}
					currentBranch={nested.info.current}
					branchAhead={nested.info.ahead ?? 0}
					branchBehind={nested.info.behind ?? 0}
					isPushing={getGitOps(watchScope, nested.path).isPushing}
					isPulling={getGitOps(watchScope, nested.path).isPulling}
					isMoreBusy={getGitOps(watchScope, nested.path).isMoreBusy}
					repoBusy={Boolean(nested.info.detached || nested.info.operation)}
					repoBusyReason={nested.info.operation ? `A ${nested.info.operation} is in progress` : nested.info.detached ? 'HEAD is detached' : ''}
					repoPath={nested.path}
					onCreateBranch={(name) => createBranch(name, nested.path)}
					onPush={() => handlePush(nested.path, getNestedSelectedRemote(nested))}
					onPull={() => handlePull(nested.path, getNestedSelectedRemote(nested))}
					onMoreAction={(action, options) => handleMoreAction(action, options, nested.path)}
					repoOperation={nested.info.operation ?? null}
					repoDetached={Boolean(nested.info.detached)}
					hasPackageJson={Boolean(nested.info.hasPackageJson)}
					hasSubmodules={Boolean(nested.info.hasSubmodules)}
					branchDraft={nestedBranchDrafts[nested.relPath] ?? ''}
					showBranchDraft={nestedShowBranchDrafts[nested.relPath] ?? false}
					onBranchDraftChange={(val) => nestedBranchDrafts = { ...nestedBranchDrafts, [nested.relPath]: val }}
					onBranchDraftVisibleChange={(val) => nestedShowBranchDrafts = { ...nestedShowBranchDrafts, [nested.relPath]: val }}
				/>
			{/if}

			<div class="flex-1 overflow-y-auto min-h-0">
				{#if nested.error}
					<div class="flex flex-col items-center justify-center gap-2 py-6 text-red-500 text-xs">
						<Icon name="lucide:triangle-alert" class="w-5 h-5 opacity-60" />
						<span>{nested.error}</span>
					</div>
				{:else}
					{#if nestedConflicted.length > 0}
						<ChangesSection
							title="Conflicts"
							icon="lucide:triangle-alert"
							files={nestedConflicted}
							section="conflicted"
							activeFilePath={activeTab?.filePath}
							activeSection={activeTab?.section ?? null}
							onViewDiff={(file, sec) => viewDiff(file, sec)}
							onResolve={(path) => openConflictResolver(path)}
						/>
					{/if}
					<ChangesSection
						title="Staged Changes"
						icon="lucide:circle-check"
						files={nestedStaged}
						section="staged"
						activeFilePath={activeTab?.filePath}
						activeSection={activeTab?.section ?? null}
						onUnstage={(path) => unstageFile(path)}
						onUnstageAll={() => unstageAll(nested.path)}
						onIgnored={(path) => void handlePathIgnored(path)}
						onStash={() => openStashPrompt('staged', nested.path)}
						onViewDiff={(file, sec) => viewDiff(file, sec)}
						busy={getGitOps(watchScope, nested.path).isStaging}
						blockedReason={busyReason('isStaging', nested.path)}
					/>
					<ChangesSection
						title="Changes"
						icon="lucide:file-pen"
						files={nestedAllChanges}
						section="unstaged"
						activeFilePath={activeTab?.filePath}
						activeSection={activeTab?.section ?? null}
						onStage={(path) => stageFile(path)}
						onStageAll={() => stageAll(nested.path)}
						onDiscard={(path) => discardFile(path)}
						onIgnored={(path) => void handlePathIgnored(path)}
						onDiscardAll={() => discardAll(nested.path)}
						onViewDiff={(file, sec) => viewDiff(file, sec)}
						busy={getGitOps(watchScope, nested.path).isStaging}
						blockedReason={busyReason('isStaging', nested.path)}
					/>
					{#if nestedTotalChanges === 0 && !isLoading}
						<div class="flex flex-col items-center justify-center gap-2 py-6 text-slate-500 text-xs">
							<Icon name="lucide:circle-check" class="w-5 h-5 opacity-30" />
							<span>Working tree clean</span>
						</div>
					{/if}
				{/if}
			</div>
	{/if}
</div>
{/snippet}

<!-- Nested repo block snippet -->
{#snippet nestedRepoBlock(nested: GitNestedRepoInfo)}
	{@const nestedSubTab = nestedBranchesSubTab(nested.relPath)}
	{@const nestedSelectionMode = nestedBranchSelectionMode(nested.relPath)}
	{@const nestedQ = nestedSearchQuery(nested.relPath)}
	{@const nestedRemoteQ = nestedRemoteSearchQuery(nested.relPath)}
	{@const localBranches = filteredNestedLocalBranches(nested)}
	{@const remoteBranches = filteredNestedRemoteBranches(nested)}
	{@const nestedRemotes = nestedRemotesList[nested.relPath] ?? []}
	{@const selectedNestedLocalBranches = nestedSelectedLocalBranches(nested.relPath)}
	{@const selectedNestedRemoteBranches = nestedSelectedRemoteBranchTargets(nested.relPath)}
	{@const nestedSelection = nestedBranchSelectionSummary(nested)}
	{@const isCollapsed = nestedReposCollapsed[nested.relPath] !== undefined
		? nestedReposCollapsed[nested.relPath]
		: true}
	{@const defaultHeight = (branchInfo?.nested && branchInfo.nested.length === 1) ? 'auto' : '260px'}
	{@const currentHeight = isCollapsed ? 'auto' : (nestedReposHeights[nested.relPath] ? `${nestedReposHeights[nested.relPath]}px` : defaultHeight)}
	<div
		class="relative flex flex-col min-h-0 bg-slate-50 dark:bg-slate-900 select-none {isCollapsed ? 'border-b border-slate-200/50 dark:border-slate-800/50' : ''}"
		class:flex-none={isCollapsed || currentHeight !== 'auto'}
		class:flex-auto={!isCollapsed && currentHeight === 'auto'}
		style="height: {currentHeight}"
	>
		{#if !isCollapsed}
			<!-- Drag handle -->
			<div
				class="group absolute top-0 left-0 right-0 h-1.5 -translate-y-1/2 cursor-ns-resize border-none bg-transparent p-0 z-10"
				role="separator"
				aria-orientation="horizontal"
				onmousedown={(e) => startNestedRepoResize(e, nested.relPath)}
				title="Drag to resize nested repo"
			>
				<span
					class="absolute left-0 right-0 top-1/2 h-px -translate-y-1/2 bg-slate-200 dark:bg-slate-700 transition-colors duration-150 group-hover:bg-violet-400"
					style:background-color={isNestedRepoResizing[nested.relPath] ? '#A683FF' : undefined}
				></span>
			</div>
		{/if}

		<div
			class="flex items-center gap-2 px-2 py-1.5 flex-shrink-0 cursor-pointer hover:bg-slate-100/50 dark:hover:bg-slate-800/30 transition-colors"
			role="button"
			tabindex="0"
			onclick={() => toggleNestedRepoCollapsed(nested.relPath)}
			onkeydown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleNestedRepoCollapsed(nested.relPath); } }}
		>
			<Icon name={isCollapsed ? "lucide:chevron-right" : "lucide:chevron-down"} class="w-4 h-4 text-slate-400 shrink-0" />
			<Icon name="lucide:folder-git-2" class="w-4 h-4 text-slate-400 shrink-0" />
			<div class="flex-1 min-w-0 flex flex-col justify-center overflow-hidden select-none">
				<div class="flex items-center gap-2 min-w-0">
					<span class="text-sm font-medium text-slate-900 dark:text-slate-100 truncate" title={nested.path}>{nested.relPath}</span>
					{#if nested.isSubmodule}<span class="shrink-0 text-3xs font-medium px-1.5 py-0.5 rounded bg-blue-500/15 text-blue-600 dark:text-blue-400">submodule</span>{/if}
				</div>
				{#if nested.error}<span class="text-xs text-red-500 truncate" title={nested.error}>{nested.error}</span>{/if}
			</div>
		</div>

		{#if !isCollapsed}
			<!-- Static Controls Header (Tabs, Search, Create Button) -->
			<div class="px-2 pb-2 mt-1.5 flex-shrink-0">
				<div class="flex items-center gap-1 pb-2">
					<button type="button" class="shrink-0 whitespace-nowrap px-2.5 py-1 text-xs font-medium rounded-md transition-colors cursor-pointer border-none {nestedSubTab === 'local' ? 'bg-violet-500/10 text-violet-600' : 'bg-transparent text-slate-500 hover:text-slate-700 dark:hover:text-slate-300'}" onclick={() => { setNestedBranchesSubTab(nested.relPath, 'local'); }}>Local ({localBranches.length})</button>
					<button type="button" class="shrink-0 whitespace-nowrap px-2.5 py-1 text-xs font-medium rounded-md transition-colors cursor-pointer border-none {nestedSubTab === 'remote' ? 'bg-violet-500/10 text-violet-600' : 'bg-transparent text-slate-500 hover:text-slate-700 dark:hover:text-slate-300'}" onclick={() => setNestedBranchesSubTab(nested.relPath, 'remote')}>Remote ({remoteBranches.length})</button>
				</div>
				{#if nestedSubTab === 'local'}
					<div class="pb-2">
						<div class="flex items-center gap-2">
							<div class="min-w-0 flex-1"><SearchField bind:value={() => nestedQ, (value) => setNestedSearchQuery(nested.relPath, value)} placeholder="Search branches..." /></div>
							{#if nestedSelectionMode}
								<div class="flex h-9 pointer-coarse:h-10 shrink-0 items-center gap-x-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/60 px-2">
									<input type="checkbox" bind:this={nestedSelectAllBranchElements[nested.relPath]} checked={nestedSelection.allSelected} onchange={() => toggleAllVisibleNestedBranches(nested)} disabled={nestedSelection.total === 0} aria-label="Select all local branches" title="Select all / clear all visible branches" />
									<span class="shrink-0 px-1 text-xs font-semibold text-slate-600 dark:text-slate-300 tabular-nums" aria-live="polite" title="{nestedSelection.count} of {nestedSelection.total} selected">{nestedSelection.count}/{nestedSelection.total}</span>
									<div class="ml-auto flex shrink-0 items-center gap-0.5">
										<button type="button" class="flex h-7 w-7 items-center justify-center rounded-md border-none bg-transparent text-slate-400 transition-all duration-150 hover:bg-violet-500/10 hover:text-slate-700 dark:hover:text-slate-200 disabled:pointer-events-none disabled:opacity-40 cursor-pointer" onclick={() => deleteBranchesWithUpstream(selectedNestedLocalBranches, nested.path)} disabled={nestedSelection.count === 0 || !!busyReason('isBranching', nested.path)} aria-label="Delete selected local branches" title="Delete selected local branches"><Icon name="lucide:trash-2" class="w-4 h-4" /></button>
										<button type="button" class="flex h-7 w-7 items-center justify-center rounded-md border-none bg-transparent text-slate-400 transition-all duration-150 hover:bg-violet-500/10 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer" onclick={() => cancelNestedBranchSelection(nested.relPath)} aria-label="Close branch selection" title="Close branch selection"><Icon name="lucide:x" class="w-4 h-4" /></button>
									</div>
								</div>
							{:else if nestedSelection.total > 0}
								<button type="button" aria-label="Select branches" title="Select branches" class="flex items-center justify-center w-9 h-9 pointer-coarse:w-10 pointer-coarse:h-10 shrink-0 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500/30 transition-colors cursor-pointer" onclick={() => startNestedBranchSelection(nested.relPath)}><Icon name="lucide:list-checks" class="w-3.5 h-3.5" /></button>
							{/if}
						</div>
					</div>
					<div>
						{#if nestedShowCreateForm[nested.relPath]}
							<div class="p-2.5 bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-slate-700 rounded-lg space-y-2">
								<input type="text" value={nestedNewBranchName(nested.relPath)} oninput={(e) => setNestedNewBranchName(nested.relPath, e.currentTarget.value)} placeholder="New branch name..." class="w-full px-2.5 py-2 text-sm bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md text-slate-900 dark:text-slate-100 outline-none focus:border-violet-500/40 focus:ring-1 focus:ring-violet-500/20" onkeydown={(e) => e.key === 'Enter' && handleCreateNestedBranch(nested)} autofocus />
								<div class="flex gap-1.5">
									<button type="button" class="flex-1 px-3 py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer border-none {nestedNewBranchName(nested.relPath).trim() ? 'bg-violet-600 text-white hover:bg-violet-700' : 'bg-slate-200 dark:bg-slate-700 text-slate-400 dark:text-slate-500 cursor-not-allowed'}" onclick={() => handleCreateNestedBranch(nested)} disabled={!nestedNewBranchName(nested.relPath).trim()}>Create Branch</button>
									<button type="button" class="px-3 py-1.5 text-xs font-medium bg-transparent border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-400 rounded-md hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer" onclick={() => toggleNestedCreateForm(nested.relPath)}>Cancel</button>
								</div>
							</div>
						{:else}
							<button type="button" class="flex items-center justify-center gap-2 w-full py-2 px-3 border border-dashed border-slate-300 dark:border-slate-600 rounded-lg text-xs text-slate-500 hover:text-violet-600 hover:border-violet-400 transition-colors cursor-pointer bg-transparent" onclick={() => toggleNestedCreateForm(nested.relPath)}><Icon name="lucide:plus" class="w-3.5 h-3.5" /><span>Create New Branch</span></button>
						{/if}
					</div>
				{:else}
					<div>
						<div class="pb-2">
							<div class="flex items-center gap-2">
								<div class="min-w-0 flex-1"><SearchField bind:value={() => nestedRemoteQ, (value) => setNestedRemoteSearchQuery(nested.relPath, value)} placeholder="Search branches..." /></div>
								{#if nestedSelectionMode}
									<div class="flex h-9 pointer-coarse:h-10 shrink-0 items-center gap-x-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/60 px-2">
										<input type="checkbox" bind:this={nestedSelectAllBranchElements[nested.relPath]} checked={nestedSelection.allSelected} onchange={() => toggleAllVisibleNestedBranches(nested)} disabled={nestedSelection.total === 0} aria-label="Select all remote branches" title="Select all / clear all visible branches" />
										<span class="shrink-0 px-1 text-xs font-semibold text-slate-600 dark:text-slate-300 tabular-nums" aria-live="polite" title="{nestedSelection.count} of {nestedSelection.total} selected">{nestedSelection.count}/{nestedSelection.total}</span>
										<div class="ml-auto flex shrink-0 items-center gap-0.5">
											<button type="button" class="flex h-7 w-7 items-center justify-center rounded-md border-none bg-transparent text-slate-400 transition-all duration-150 hover:bg-violet-500/10 hover:text-slate-700 dark:hover:text-slate-200 disabled:pointer-events-none disabled:opacity-40 cursor-pointer" onclick={() => confirmDeleteRemoteBranches(selectedNestedRemoteBranches, nested.path)} disabled={nestedSelection.count === 0 || !!busyReason('isBranching', nested.path)} aria-label="Delete selected remote branches" title="Delete selected remote branches"><Icon name="lucide:trash-2" class="w-4 h-4" /></button>
											<button type="button" class="flex h-7 w-7 items-center justify-center rounded-md border-none bg-transparent text-slate-400 transition-all duration-150 hover:bg-violet-500/10 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer" onclick={() => cancelNestedBranchSelection(nested.relPath)} aria-label="Close branch selection" title="Close branch selection"><Icon name="lucide:x" class="w-4 h-4" /></button>
										</div>
									</div>
								{:else if nestedSelection.total > 0}
									<button type="button" aria-label="Select branches" title="Select branches" class="flex items-center justify-center w-9 h-9 pointer-coarse:w-10 pointer-coarse:h-10 shrink-0 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500/30 transition-colors cursor-pointer" onclick={() => startNestedBranchSelection(nested.relPath)}><Icon name="lucide:list-checks" class="w-3.5 h-3.5" /></button>
								{/if}
							</div>
						</div>
					</div>
				{/if}
			</div>

			<!-- Scrollable Branches Area -->
			<div class="flex-1 overflow-y-auto px-2 pb-2 min-h-0">
				{#if nestedSubTab === 'local'}
					<div class="space-y-0.5">
						{#if localBranches.length === 0}
							<div class="flex flex-col items-center justify-center gap-2 py-6 text-slate-500 text-xs"><Icon name="lucide:git-branch" class="w-5 h-5 opacity-30" /><span>{nestedQ ? 'No branches match your search' : 'No branches'}</span></div>
						{:else}
							{#each localBranches as branch (branch.name)}
								{@render nestedRepoBranchRow(nested, branch, nestedSelectionMode, selectedNestedLocalBranches.includes(branch.name))}
							{/each}
						{/if}
					</div>
				{:else}
					<div class="space-y-0.5">
						<div class="pb-2">
							{#if nestedShowAddRemoteForm[nested.relPath]}
								<div class="p-2.5 bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-slate-700 rounded-lg space-y-2">
									<input type="text" value={nestedNewRemoteNames[nested.relPath] ?? ''} oninput={(e) => nestedNewRemoteNames = { ...nestedNewRemoteNames, [nested.relPath]: e.currentTarget.value }} placeholder="Remote name (e.g. origin)..." class="w-full px-2.5 py-2 text-sm bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md text-slate-900 dark:text-slate-100 outline-none focus:border-violet-500/40 focus:ring-1 focus:ring-violet-500/20" disabled={nestedAddingRemote[nested.relPath]} />
									<input type="text" value={nestedNewRemoteUrls[nested.relPath] ?? ''} oninput={(e) => nestedNewRemoteUrls = { ...nestedNewRemoteUrls, [nested.relPath]: e.currentTarget.value }} placeholder="Repository URL..." class="w-full px-2.5 py-2 text-sm bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md text-slate-900 dark:text-slate-100 outline-none focus:border-violet-500/40 focus:ring-1 focus:ring-violet-500/20" onkeydown={(e) => e.key === 'Enter' && handleNestedAddRemote(nested.relPath)} disabled={nestedAddingRemote[nested.relPath]} />
									<div class="flex gap-1.5">
										<button type="button" class="flex-1 px-3 py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer border-none {(nestedNewRemoteNames[nested.relPath] ?? '').trim() && (nestedNewRemoteUrls[nested.relPath] ?? '').trim() && !nestedAddingRemote[nested.relPath] ? 'bg-violet-600 text-white hover:bg-violet-700' : 'bg-slate-200 dark:bg-slate-700 text-slate-400 dark:text-slate-500 cursor-not-allowed'}" onclick={() => handleNestedAddRemote(nested.relPath)} disabled={nestedAddingRemote[nested.relPath] || !(nestedNewRemoteNames[nested.relPath] ?? '').trim() || !(nestedNewRemoteUrls[nested.relPath] ?? '').trim()}>Add Remote</button>
										<button type="button" class="px-3 py-1.5 text-xs font-medium bg-transparent border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-400 rounded-md hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer" onclick={() => { nestedShowAddRemoteForm = { ...nestedShowAddRemoteForm, [nested.relPath]: false }; nestedNewRemoteNames = { ...nestedNewRemoteNames, [nested.relPath]: '' }; nestedNewRemoteUrls = { ...nestedNewRemoteUrls, [nested.relPath]: '' }; }}>Cancel</button>
									</div>
								</div>
							{:else}
								<button type="button" class="flex items-center justify-center gap-2 w-full py-2 px-3 border border-dashed border-slate-300 dark:border-slate-600 rounded-lg text-xs text-slate-500 hover:text-violet-600 hover:border-violet-400 transition-colors cursor-pointer bg-transparent" onclick={() => nestedShowAddRemoteForm = { ...nestedShowAddRemoteForm, [nested.relPath]: true }}><Icon name="lucide:plus" class="w-3.5 h-3.5" /><span>Add Remote</span></button>
							{/if}
						</div>
						{#if nestedRemotes.length === 0}
							<div class="flex flex-col items-center justify-center gap-2 py-6 text-slate-500 text-xs"><Icon name="lucide:server-off" class="w-5 h-5 opacity-30" /><span>No remote connections</span></div>
						{:else}
							{#each nestedRemotes as remote (remote.name)}
								{@const remoteName = remote.name}
								{@const rbList = remoteBranches.filter(b => b.name.startsWith(remoteName + '/'))}
								{@const isActiveRemote = remoteName === getNestedSelectedRemote(nested)}
								{@const remoteRowActions = remoteActions(remote, isActiveRemote, nested.path, { onSetActive: () => setNestedActiveRemote(remoteName, nested.relPath), onEdit: () => { nestedEditingRemote = { ...nestedEditingRemote, [nested.relPath]: remoteName }; nestedEditRemoteNames = { ...nestedEditRemoteNames, [nested.relPath]: remoteName }; nestedEditRemoteUrls = { ...nestedEditRemoteUrls, [nested.relPath]: remote.fetchUrl || remote.pushUrl || '' }; }, onFetch: () => void handleNestedFetchRemote(remoteName, nested.relPath), onRemove: () => void handleNestedRemoveRemote(remoteName, nested.relPath) })}
								{@const isEditing = nestedEditingRemote[nested.relPath] === remoteName}
								<div>
									{#if isEditing}
										<div class="p-2.5 bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-slate-700 rounded-lg space-y-2">
											<input type="text" value={nestedEditRemoteNames[nested.relPath] ?? ''} oninput={(e) => nestedEditRemoteNames = { ...nestedEditRemoteNames, [nested.relPath]: e.currentTarget.value }} placeholder="Remote name..." class="w-full px-2.5 py-2 text-sm bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md text-slate-900 dark:text-slate-100 outline-none focus:border-violet-500/40 focus:ring-1 focus:ring-violet-500/20" disabled={nestedSavingRemote[nested.relPath]} />
											<input type="text" value={nestedEditRemoteUrls[nested.relPath] ?? ''} oninput={(e) => nestedEditRemoteUrls = { ...nestedEditRemoteUrls, [nested.relPath]: e.currentTarget.value }} placeholder="Repository URL..." class="w-full px-2.5 py-2 text-sm bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md text-slate-900 dark:text-slate-100 outline-none focus:border-violet-500/40 focus:ring-1 focus:ring-violet-500/20" onkeydown={(e) => e.key === 'Enter' && handleNestedSaveRemote(nested.relPath)} disabled={nestedSavingRemote[nested.relPath]} />
											<div class="flex gap-1.5">
												<button type="button" class="flex-1 px-3 py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer border-none {(nestedEditRemoteNames[nested.relPath] ?? '').trim() && (nestedEditRemoteUrls[nested.relPath] ?? '').trim() && !nestedSavingRemote[nested.relPath] ? 'bg-violet-600 text-white hover:bg-violet-700' : 'bg-slate-200 dark:bg-slate-700 text-slate-400 dark:text-slate-500 cursor-not-allowed'}" onclick={() => handleNestedSaveRemote(nested.relPath)} disabled={nestedSavingRemote[nested.relPath] || !(nestedEditRemoteNames[nested.relPath] ?? '').trim() || !(nestedEditRemoteUrls[nested.relPath] ?? '').trim()}>Save</button>
												<button type="button" class="px-3 py-1.5 text-xs font-medium bg-transparent border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-400 rounded-md hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer" onclick={() => { nestedEditingRemote = { ...nestedEditingRemote, [nested.relPath]: null }; nestedEditRemoteNames = { ...nestedEditRemoteNames, [nested.relPath]: '' }; nestedEditRemoteUrls = { ...nestedEditRemoteUrls, [nested.relPath]: '' }; }}>Cancel</button>
											</div>
										</div>
									{:else}
										<!-- svelte-ignore a11y_no_static_element_interactions -->
										<div class="group flex items-center gap-1.5 pl-1.5 pr-2.5 py-1.5 rounded-md border transition-colors select-none {isActiveRemote ? 'bg-violet-500/10 border-violet-500/20' : 'border-transparent hover:bg-slate-100 dark:hover:bg-slate-800/60'}" oncontextmenu={(e) => rowContextMenu(e, remoteRowActions, remoteName)}>
											<Icon name="lucide:server" class="w-4 h-4 shrink-0 text-slate-400" />
											<div class="flex-1 min-w-0 flex flex-col justify-center overflow-hidden">
												<div class="flex min-w-0 items-center gap-2">
													<span class="min-w-0 text-sm font-medium text-slate-900 dark:text-slate-100 leading-tight truncate">{remoteName}</span>
													{#if isActiveRemote}<span class="shrink-0 text-3xs font-medium px-1.5 py-0.5 rounded bg-violet-500/15 text-violet-600 dark:text-violet-400">Active</span>{/if}
												</div>
											</div>
											{#if !nestedSelectionMode}<RowActions actions={remoteRowActions} title={remoteName} />{/if}
										</div>
									{/if}
									{#if rbList.length > 0}
										<div class="ml-5 mt-0.5 mb-1 border-l border-slate-200 dark:border-slate-700 pl-2 space-y-0.5">
											{#each rbList as branch (branch.name)}
												{@const branchRelativeDate = formatRelativeTime(branch.lastCommitDate)}
												{@const shortName = branch.name.substring(remoteName.length + 1)}
												{@const isSelected = selectedNestedRemoteBranches.some(target => target.remote === remoteName && target.branch === shortName)}
												<div class="group/rb flex items-center gap-1.5 px-2 py-1.5 rounded-md transition-colors select-none {nestedSelectionMode ? 'cursor-pointer' : ''} {nestedSelectionMode && isSelected ? 'bg-violet-500/10 text-violet-700 dark:text-violet-300' : 'hover:bg-slate-100 dark:hover:bg-slate-800/60'}" role={nestedSelectionMode ? 'button' : undefined} tabindex={nestedSelectionMode ? 0 : undefined} aria-pressed={nestedSelectionMode ? isSelected : undefined} onclick={() => nestedSelectionMode && toggleNestedSelectedRemoteBranch(nested.relPath, remoteName, shortName)} onkeydown={(e) => { if (nestedSelectionMode && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); toggleNestedSelectedRemoteBranch(nested.relPath, remoteName, shortName); } }} oncontextmenu={(e) => rowContextMenu(e, remoteBranchActions(branch, remoteName, nested.path), shortName)}>
													{#if nestedSelectionMode}<input type="checkbox" checked={isSelected} onclick={(event) => event.stopPropagation()} onchange={() => toggleNestedSelectedRemoteBranch(nested.relPath, remoteName, shortName)} onkeydown={(event) => event.stopPropagation()} aria-label="Select remote branch {shortName} on {remoteName}" />{/if}
													<div class="flex-1 min-w-0 flex flex-col justify-center overflow-hidden">
														<span class="text-sm text-slate-700 dark:text-slate-300 whitespace-nowrap leading-tight truncate" title={branch.name}>{shortName}</span>
														{#if branchRelativeDate}<span class="text-xs text-slate-500 leading-tight">{branchRelativeDate}</span>{/if}
													</div>
													{#if !nestedSelectionMode}<RowActions actions={remoteBranchActions(branch, remoteName, nested.path)} title={shortName} />{/if}
												</div>
											{/each}
										</div>
									{/if}
								</div>
							{/each}
						{/if}
					</div>
				{/if}
			</div>
		{/if}
	</div>
{/snippet}

<!-- Nested repo log block snippet -->
{#snippet nestedLogBlock(nested: GitNestedRepoInfo)}
	{@const commitsList = nestedCommits[nested.relPath] || []}
	{@const isCollapsed = nestedReposCollapsed[nested.relPath] !== undefined
		? nestedReposCollapsed[nested.relPath]
		: true}
	{@const defaultHeight = (branchInfo?.nested && branchInfo.nested.length === 1) ? 'auto' : '260px'}
	{@const currentHeight = isCollapsed ? 'auto' : (nestedReposHeights[nested.relPath] ? `${nestedReposHeights[nested.relPath]}px` : defaultHeight)}
	{@const filteredNested = filteredNestedCommits(nested)}
	<div
		class="relative flex flex-col min-h-0 bg-slate-50 dark:bg-slate-900 select-none {isCollapsed ? 'border-b border-slate-200/50 dark:border-slate-800/50' : ''}"
		class:flex-none={isCollapsed || currentHeight !== 'auto'}
		class:flex-auto={!isCollapsed && currentHeight === 'auto'}
		style="height: {currentHeight}"
	>
		{#if !isCollapsed}
			<!-- Drag handle -->
			<div
				class="group absolute top-0 left-0 right-0 h-1.5 -translate-y-1/2 cursor-ns-resize border-none bg-transparent p-0 z-10"
				role="separator"
				aria-orientation="horizontal"
				onmousedown={(e) => startNestedLogResize(e, nested.relPath)}
				title="Drag to resize nested repo log"
			>
				<span
					class="absolute left-0 right-0 top-1/2 h-px -translate-y-1/2 bg-slate-200 dark:bg-slate-700 transition-colors duration-150 group-hover:bg-violet-400"
					style:background-color={isNestedRepoResizing[nested.relPath] ? '#A683FF' : undefined}
				></span>
			</div>
		{/if}

		<div
			class="flex items-center gap-2 px-2 py-1.5 flex-shrink-0 cursor-pointer hover:bg-slate-100/50 dark:hover:bg-slate-800/30 transition-colors"
			role="button"
			tabindex="0"
			onclick={() => toggleNestedRepoCollapsed(nested.relPath)}
			onkeydown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleNestedRepoCollapsed(nested.relPath); } }}
		>
			<Icon name={isCollapsed ? "lucide:chevron-right" : "lucide:chevron-down"} class="w-4 h-4 text-slate-400 shrink-0" />
			<Icon name="lucide:folder-git-2" class="w-4 h-4 text-slate-400 shrink-0" />
			<div class="flex-1 min-w-0 flex flex-col justify-center overflow-hidden select-none">
				<div class="flex items-center gap-2 min-w-0">
					<span class="text-sm font-medium text-slate-900 dark:text-slate-100 truncate" title={nested.path}>{nested.relPath}</span>
					{#if nested.isSubmodule}<span class="shrink-0 text-3xs font-medium px-1.5 py-0.5 rounded bg-blue-500/15 text-blue-600 dark:text-blue-400">submodule</span>{/if}
				</div>
				{#if nested.error}<span class="text-xs text-red-500 truncate" title={nested.error}>{nested.error}</span>{/if}
			</div>
		</div>

		{#if !isCollapsed}
			<div class="flex-1 min-h-0 flex flex-col">
				{#if commitsList.length > 0 && filteredNested.length === 0 && hasHistoryFilter}
					<div class="flex flex-col items-center justify-center gap-1 py-6 text-slate-500 text-xs">
						<Icon name="lucide:search-x" class="w-5 h-5 opacity-30" />
						<span>No matches</span>
					</div>
				{:else}
					<GitLog
						commits={filteredNested}
						originalCommits={commitsList}
						searchQuery={historySearchTerm}
						isLoading={nestedIsLogLoading[nested.relPath] || false}
						hasMore={nestedLogHasMore[nested.relPath] || false}
						activeHash={activeTab?.commitHash ?? null}
						onLoadMore={() => loadNestedLog(nested.relPath, nested.path)}
						onViewCommit={(hash) => viewCommitDiff(hash, nested.path)}
						onCheckoutCommit={(hash) => checkoutCommit(hash, nested.path)}
						isCheckingOut={getGitOps(watchScope, nested.path).isBranching}
						getRemoteCommitUrl={(hash) => buildRemoteCommitUrl(hash, nested.path)}
					/>
				{/if}
			</div>
		{/if}
	</div>
{/snippet}

<!-- Nested repo stash block snippet -->
{#snippet nestedStashBlock(nested: GitNestedRepoInfo)}
	{@const nestedStashes = stashEntries.filter(e => e.repoPath === nested.path)}
	{@const isCollapsed = nestedReposCollapsed[nested.relPath] !== undefined
		? nestedReposCollapsed[nested.relPath]
		: true}
	{@const defaultHeight = (branchInfo?.nested && branchInfo.nested.length === 1) ? 'auto' : '260px'}
	{@const currentHeight = isCollapsed ? 'auto' : (nestedReposHeights[nested.relPath] ? `${nestedReposHeights[nested.relPath]}px` : defaultHeight)}
	<div
		class="relative flex flex-col min-h-0 bg-slate-50 dark:bg-slate-900 select-none border-t border-slate-200/60 dark:border-slate-800/60 {isCollapsed ? 'border-b border-slate-200/50 dark:border-slate-800/50' : ''}"
		class:flex-none={isCollapsed || currentHeight !== 'auto'}
		class:flex-auto={!isCollapsed && currentHeight === 'auto'}
		style="height: {currentHeight}"
	>
		{#if !isCollapsed}
			<!-- Drag handle -->
			<div
				class="group absolute top-0 left-0 right-0 h-1.5 -translate-y-1/2 cursor-ns-resize border-none bg-transparent p-0 z-10"
				role="separator"
				aria-orientation="horizontal"
				onmousedown={(e) => startNestedStashResize(e, nested.relPath)}
				title="Drag to resize nested repo stash"
			>
				<span
					class="absolute left-0 right-0 top-1/2 h-px -translate-y-1/2 bg-slate-200 dark:bg-slate-700 transition-colors duration-150 group-hover:bg-violet-400"
					style:background-color={isNestedRepoResizing[nested.relPath] ? '#A683FF' : undefined}
				></span>
			</div>
		{/if}

		<div
			class="flex items-center gap-2 px-2 py-1.5 flex-shrink-0 cursor-pointer hover:bg-slate-100/50 dark:hover:bg-slate-800/30 transition-colors"
			role="button"
			tabindex="0"
			onclick={() => toggleNestedRepoCollapsed(nested.relPath)}
			onkeydown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleNestedRepoCollapsed(nested.relPath); } }}
		>
			<Icon name={isCollapsed ? "lucide:chevron-right" : "lucide:chevron-down"} class="w-4 h-4 text-slate-400 shrink-0" />
			<Icon name="lucide:folder-git-2" class="w-4 h-4 text-slate-400 shrink-0" />
			<div class="flex-1 min-w-0 flex flex-col justify-center overflow-hidden select-none">
				<div class="flex items-center gap-2 min-w-0">
					<span class="text-sm font-medium text-slate-900 dark:text-slate-100 truncate" title={nested.path}>{nested.relPath}</span>
					{#if nested.isSubmodule}<span class="shrink-0 text-3xs font-medium px-1.5 py-0.5 rounded bg-blue-500/15 text-blue-600 dark:text-blue-400">submodule</span>{/if}
					{#if nestedStashes.length > 0}<span class="shrink-0 min-w-4 h-4 px-1 rounded-full bg-violet-500/15 text-violet-600 dark:text-violet-400 text-3xs font-semibold flex items-center justify-center">{nestedStashes.length}</span>{/if}
				</div>
				{#if nested.error}<span class="text-xs text-red-500 truncate" title={nested.error}>{nested.error}</span>{/if}
			</div>
		</div>

		{#if !isCollapsed}
			<div class="flex-1 min-h-0 flex flex-col px-2 overflow-y-auto">
				{#if nested.error}
					<div class="flex flex-col items-center justify-center gap-2 py-6 text-red-500 text-xs">
						<Icon name="lucide:triangle-alert" class="w-5 h-5 opacity-60" />
						<span>{nested.error}</span>
					</div>
				{:else}
					<div class="pb-2 pt-1.5">
						{#if showStashSaveForm && stashRepoPath === nested.path}
							<div class="p-2.5 bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-slate-700 rounded-lg space-y-2">
								<input type="text" data-stash-message-input bind:value={stashMessage} placeholder="Stash message (optional)..." class="field" onkeydown={(e) => e.key === 'Enter' && handleStashSave()} />
								<div class="flex gap-1 p-0.5 bg-slate-100 dark:bg-slate-800 rounded-md">
									<button type="button" class="flex-1 px-2 py-1 text-xs font-medium rounded transition-colors cursor-pointer border-none {stashScope === 'all' ? 'bg-white dark:bg-slate-700 text-slate-900 dark:text-slate-100 shadow-sm' : 'bg-transparent text-slate-500 hover:text-slate-700 dark:hover:text-slate-300'}" onclick={() => stashScope = 'all'} title="Staged and unstaged changes to tracked files">Tracked</button>
									<button type="button" class="flex-1 px-2 py-1 text-xs font-medium rounded transition-colors cursor-pointer border-none {stashScope === 'untracked' ? 'bg-white dark:bg-slate-700 text-slate-900 dark:text-slate-100 shadow-sm' : 'bg-transparent text-slate-500 hover:text-slate-700 dark:hover:text-slate-300'}" onclick={() => stashScope = 'untracked'} title="Tracked changes plus untracked files (--include-untracked)">+ Untracked</button>
<button type="button" class="flex-1 px-2 py-1 text-xs font-medium rounded transition-colors cursor-pointer border-none {stashScope === 'staged' ? 'bg-white dark:bg-slate-700 text-slate-900 dark:text-slate-100 shadow-sm' : 'bg-transparent text-slate-500 hover:text-slate-700 dark:hover:text-slate-300'}" onclick={() => stashScope = 'staged'} title="Only what is staged (--staged)">Staged only</button>
								</div>
								<div class="flex gap-1.5">
									<button type="button" class="flex-1 px-3 py-1.5 text-xs font-medium rounded-md bg-violet-600 text-white hover:bg-violet-700 transition-colors cursor-pointer border-none disabled:opacity-40 disabled:cursor-not-allowed" onclick={handleStashSave} disabled={!!busyReason('isStashing', nested.path)}>Stash Changes</button>
									<button type="button" class="px-3 py-1.5 text-xs font-medium bg-transparent border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-400 rounded-md hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer" onclick={() => { showStashSaveForm = false; stashMessage = ''; stashScope = 'all'; stashRepoPath = undefined; }}>Cancel</button>
								</div>
							</div>
						{:else}
							<button type="button" class="flex items-center justify-center gap-2 w-full py-2 px-3 border border-dashed border-slate-300 dark:border-slate-600 rounded-lg text-xs text-slate-500 hover:text-violet-600 hover:border-violet-400 transition-colors cursor-pointer bg-transparent" onclick={() => { stashScope = 'all'; stashRepoPath = nested.path; showStashSaveForm = true; }}><Icon name="lucide:plus" class="w-3.5 h-3.5" /><span>Stash Current Changes</span></button>
						{/if}
					</div>
					{#if nestedStashes.length === 0}
						<div class="flex flex-col items-center justify-center gap-2 py-6 text-slate-500 text-xs">
							<Icon name="lucide:archive" class="w-5 h-5 opacity-30" />
							<span>No stashed changes</span>
						</div>
					{:else}
						<div class="space-y-0.5 pb-2">
							{#each nestedStashes as entry (getStashKey(entry))}
								{@const relativeDate = formatRelativeTime(entry.date)}
								{@const key = getStashKey(entry)}
								{@const stashExpanded = expandedStashes.has(key)}
								{@const sFiles = stashFileState[key]}
								<div>
									<div
										class="group flex items-center gap-1.5 pl-1.5 pr-2.5 py-1.5 rounded-md hover:bg-slate-100 dark:hover:bg-slate-800/60 transition-colors cursor-pointer"
										role="button"
										tabindex="0"
										onclick={() => toggleStashExpanded(entry)}
										oncontextmenu={(e) => rowContextMenu(e, stashActions(entry), entry.message)}
										onkeydown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleStashExpanded(entry); } }}
									>
										<Icon name={stashExpanded ? 'lucide:chevron-down' : 'lucide:chevron-right'} class="w-3.5 h-3.5 shrink-0 text-slate-400" />
										<div class="flex-1 min-w-0 flex flex-col justify-center overflow-hidden">
											<p class="text-sm font-medium text-slate-900 dark:text-slate-100 truncate">{entry.message}</p>
											<p class="text-xs text-slate-400 dark:text-slate-500">
												<span>stash@&#123;{entry.index}&#125;</span>
												{#if relativeDate}
													<span class="mx-1">·</span><span>{relativeDate}</span>
												{/if}
											</p>
										</div>
										<RowActions actions={stashActions(entry)} title={entry.message} />
									</div>
									{#if stashExpanded}
										<div class="ml-5 mt-0.5 mb-1 border-l border-slate-200 dark:border-slate-700 pl-2 space-y-0.5">
											{#if sFiles?.isLoading && sFiles.files.length === 0}
												<div class="flex items-center gap-2 py-1.5 text-xs text-slate-400"><div class="w-3 h-3 border border-slate-400 border-t-transparent rounded-full animate-spin"></div><span>Loading files...</span></div>
											{:else if !sFiles || sFiles.files.length === 0}
												<div class="py-1.5 text-xs text-slate-400">No files</div>
											{:else}
												{#each sFiles.files as file (`${key}:${file.oldPath}:${file.newPath}`)}
													{@const filePath = file.newPath || file.oldPath}
													{@const fileParts = splitPath(filePath)}
													<button type="button" class="flex items-center gap-2 w-full px-2 py-1.5 rounded-md text-left hover:bg-slate-100 dark:hover:bg-slate-800/60 transition-colors bg-transparent border-none cursor-pointer" onclick={() => viewStashFileDiff(file, entry)} title={filePath}><Icon name={getFileIcon(fileParts.fileName) as IconName} class="w-4 h-4 shrink-0" /><PathLabel path={filePath} nameClass="text-slate-600 dark:text-slate-300" /><span class="w-4 text-center text-sm font-bold {getGitStatusColor(file.status)} shrink-0">{getGitStatusLabel(file.status)}</span></button>
												{/each}
											{/if}
										</div>
									{/if}
								</div>
							{/each}
						</div>
					{/if}
				{/if}
			</div>
		{/if}
	</div>
{/snippet}

<!-- Nested repo tags block snippet -->
{#snippet nestedTagBlock(nested: GitNestedRepoInfo)}
	{@const nestedTags = tags.filter(t => t.repoPath === nested.path)}
	{@const isCollapsed = nestedReposCollapsed[nested.relPath] !== undefined
		? nestedReposCollapsed[nested.relPath]
		: true}
	{@const defaultHeight = (branchInfo?.nested && branchInfo.nested.length === 1) ? 'auto' : '260px'}
	{@const currentHeight = isCollapsed ? 'auto' : (nestedReposHeights[nested.relPath] ? `${nestedReposHeights[nested.relPath]}px` : defaultHeight)}
	<div
		class="relative flex flex-col min-h-0 bg-slate-50 dark:bg-slate-900 select-none border-t border-slate-200/60 dark:border-slate-800/60 {isCollapsed ? 'border-b border-slate-200/50 dark:border-slate-800/50' : ''}"
		class:flex-none={isCollapsed || currentHeight !== 'auto'}
		class:flex-auto={!isCollapsed && currentHeight === 'auto'}
		style="height: {currentHeight}"
	>
		{#if !isCollapsed}
			<!-- Drag handle -->
			<div
				class="group absolute top-0 left-0 right-0 h-1.5 -translate-y-1/2 cursor-ns-resize border-none bg-transparent p-0 z-10"
				role="separator"
				aria-orientation="horizontal"
				onmousedown={(e) => startNestedTagsResize(e, nested.relPath)}
				title="Drag to resize nested repo tags"
			>
				<span
					class="absolute left-0 right-0 top-1/2 h-px -translate-y-1/2 bg-slate-200 dark:bg-slate-700 transition-colors duration-150 group-hover:bg-violet-400"
					style:background-color={isNestedRepoResizing[nested.relPath] ? '#A683FF' : undefined}
				></span>
			</div>
		{/if}

		<div
			class="flex items-center gap-2 px-2 py-1.5 flex-shrink-0 cursor-pointer hover:bg-slate-100/50 dark:hover:bg-slate-800/30 transition-colors"
			role="button"
			tabindex="0"
			onclick={() => toggleNestedRepoCollapsed(nested.relPath)}
			onkeydown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleNestedRepoCollapsed(nested.relPath); } }}
		>
			<Icon name={isCollapsed ? "lucide:chevron-right" : "lucide:chevron-down"} class="w-4 h-4 text-slate-400 shrink-0" />
			<Icon name="lucide:folder-git-2" class="w-4 h-4 text-slate-400 shrink-0" />
			<div class="flex-1 min-w-0 flex flex-col justify-center overflow-hidden select-none">
				<div class="flex items-center gap-2 min-w-0">
					<span class="text-sm font-medium text-slate-900 dark:text-slate-100 truncate" title={nested.path}>{nested.relPath}</span>
					{#if nested.isSubmodule}<span class="shrink-0 text-3xs font-medium px-1.5 py-0.5 rounded bg-blue-500/15 text-blue-600 dark:text-blue-400">submodule</span>{/if}
					{#if nestedTags.length > 0}<span class="shrink-0 min-w-4 h-4 px-1 rounded-full bg-violet-500/15 text-violet-600 dark:text-violet-400 text-3xs font-semibold flex items-center justify-center">{nestedTags.length}</span>{/if}
				</div>
				{#if nested.error}<span class="text-xs text-red-500 truncate" title={nested.error}>{nested.error}</span>{/if}
			</div>
		</div>

		{#if !isCollapsed}
			<div class="flex-1 min-h-0 flex flex-col px-2 overflow-y-auto">
				{#if nested.error}
					<div class="flex flex-col items-center justify-center gap-2 py-6 text-red-500 text-xs">
						<Icon name="lucide:triangle-alert" class="w-5 h-5 opacity-60" />
						<span>{nested.error}</span>
					</div>
				{:else}
					<div class="pb-2 pt-1.5">
						{#if showCreateTagForm && tagRepoPath === nested.path}
							<div class="p-2.5 bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-slate-700 rounded-lg space-y-2">
								<input
									type="text"
									bind:value={newTagName}
									placeholder="Tag name (e.g. v1.0.0)..."
									class="field"
									onkeydown={(e) => e.key === 'Enter' && !newTagMessage && handleCreateTag()}
								/>
								<input
									type="text"
									bind:value={newTagMessage}
									placeholder="Tag message (optional, makes annotated tag)..."
									class="field"
									onkeydown={(e) => e.key === 'Enter' && handleCreateTag()}
								/>
								<div class="flex gap-1.5">
									<button
										type="button"
										class="flex-1 px-3 py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer border-none
											{newTagName.trim()
												? 'bg-violet-600 text-white hover:bg-violet-700'
												: 'bg-slate-200 dark:bg-slate-700 text-slate-400 dark:text-slate-500 cursor-not-allowed'}"
										onclick={handleCreateTag}
										disabled={!newTagName.trim() || getGitOps(watchScope, nested.path).isTagging}
									>
										Create Tag
									</button>
									<button
										type="button"
										class="px-3 py-1.5 text-xs font-medium bg-transparent border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-400 rounded-md hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
										onclick={() => { showCreateTagForm = false; newTagName = ''; newTagMessage = ''; tagRepoPath = undefined; }}
									>
										Cancel
									</button>
								</div>
							</div>
						{:else}
							<button
								type="button"
								class="flex items-center justify-center gap-2 w-full py-2 px-3 border border-dashed border-slate-300 dark:border-slate-600 rounded-lg text-xs text-slate-500 hover:text-violet-600 hover:border-violet-400 transition-colors cursor-pointer bg-transparent"
								onclick={() => { tagRepoPath = nested.path; showCreateTagForm = true; }}
							>
								<Icon name="lucide:plus" class="w-3.5 h-3.5" />
								<span>Create New Tag</span>
							</button>
						{/if}
					</div>
					{#if nestedTags.length === 0}
						<div class="flex flex-col items-center justify-center gap-2 py-6 text-slate-500 text-xs">
							<Icon name="lucide:tag" class="w-5 h-5 opacity-30" />
							<span>No tags</span>
						</div>
					{:else}
						<div class="space-y-1 pb-2">
							{#each nestedTags as tag (tag.name)}
								{@const tagRelativeDate = formatRelativeTime(tag.date)}
								<!-- svelte-ignore a11y_no_static_element_interactions -->
								<div class="group flex items-center gap-2 px-2 py-1.5 rounded-md hover:bg-slate-100 dark:hover:bg-slate-800/60 transition-colors" oncontextmenu={(e) => rowContextMenu(e, tagActions(tag, nested.path), tag.name)}>
									<div class="flex-1 min-w-0">
										<p class="text-sm font-medium text-slate-900 dark:text-slate-100 truncate">{tag.name}</p>
										<div class="flex min-w-0 items-center gap-1.5">
											<button
												type="button"
												class="text-xs font-mono text-slate-400 dark:text-slate-500 hover:text-violet-600 dark:hover:text-violet-400 bg-transparent border-none cursor-pointer p-0 shrink-0 transition-colors"
												onclick={(e) => copyTagHash(tag.hash, e)}
												title="Copy tag hash"
											>{tag.hash.slice(0, 7)}</button>
											{#if tagRelativeDate}<span class="text-xs text-slate-400 dark:text-slate-500 shrink-0 whitespace-nowrap">{tagRelativeDate}</span>{/if}
											{#if tag.message}
												<span class="flex-1 min-w-0 text-xs text-slate-400 dark:text-slate-500 truncate">{tag.message}</span>
											{/if}
										</div>
									</div>
									<RowActions actions={tagActions(tag, nested.path)} title={tag.name} />
								</div>
							{/each}
						</div>
					{/if}
				{/if}
			</div>
		{/if}
	</div>
{/snippet}

<!-- Nested repo contributors block snippet -->
{#snippet nestedContributorBlock(nested: GitNestedRepoInfo)}
	{@const nestedContribs = nestedContributors[nested.relPath] ?? []}
	{@const nestedTotal = nestedContributorTotal[nested.relPath] ?? 0}
	{@const isLoadingNested = nestedIsContributorsLoading[nested.relPath] ?? false}
	{@const isCollapsed = nestedReposCollapsed[nested.relPath] !== undefined
		? nestedReposCollapsed[nested.relPath]
		: true}
	{@const defaultHeight = (branchInfo?.nested && branchInfo.nested.length === 1) ? 'auto' : '260px'}
	{@const currentHeight = isCollapsed ? 'auto' : (nestedReposHeights[nested.relPath] ? `${nestedReposHeights[nested.relPath]}px` : defaultHeight)}
	<div
		class="relative flex flex-col min-h-0 bg-slate-50 dark:bg-slate-900 select-none border-t border-slate-200/60 dark:border-slate-800/60 {isCollapsed ? 'border-b border-slate-200/50 dark:border-slate-800/50' : ''}"
		class:flex-none={isCollapsed || currentHeight !== 'auto'}
		class:flex-auto={!isCollapsed && currentHeight === 'auto'}
		style="height: {currentHeight}"
	>
		{#if !isCollapsed}
			<!-- Drag handle -->
			<div
				class="group absolute top-0 left-0 right-0 h-1.5 -translate-y-1/2 cursor-ns-resize border-none bg-transparent p-0 z-10"
				role="separator"
				aria-orientation="horizontal"
				onmousedown={(e) => startNestedContributorsResize(e, nested.relPath)}
				title="Drag to resize nested repo contributors"
			>
				<span
					class="absolute left-0 right-0 top-1/2 h-px -translate-y-1/2 bg-slate-200 dark:bg-slate-700 transition-colors duration-150 group-hover:bg-violet-400"
					style:background-color={isNestedRepoResizing[nested.relPath] ? '#A683FF' : undefined}
				></span>
			</div>
		{/if}

		<div
			class="flex items-center gap-2 px-2 py-1.5 flex-shrink-0 cursor-pointer hover:bg-slate-100/50 dark:hover:bg-slate-800/30 transition-colors"
			role="button"
			tabindex="0"
			onclick={() => toggleNestedRepoCollapsed(nested.relPath)}
			onkeydown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleNestedRepoCollapsed(nested.relPath); } }}
		>
			<Icon name={isCollapsed ? "lucide:chevron-right" : "lucide:chevron-down"} class="w-4 h-4 text-slate-400 shrink-0" />
			<Icon name="lucide:folder-git-2" class="w-4 h-4 text-slate-400 shrink-0" />
			<div class="flex-1 min-w-0 flex flex-col justify-center overflow-hidden select-none">
				<div class="flex items-center gap-2 min-w-0">
					<span class="text-sm font-medium text-slate-900 dark:text-slate-100 truncate" title={nested.path}>{nested.relPath}</span>
					{#if nested.isSubmodule}<span class="shrink-0 text-3xs font-medium px-1.5 py-0.5 rounded bg-blue-500/15 text-blue-600 dark:text-blue-400">submodule</span>{/if}
					{#if nestedContribs.length > 0}<span class="shrink-0 min-w-4 h-4 px-1 rounded-full bg-violet-500/15 text-violet-600 dark:text-violet-400 text-3xs font-semibold flex items-center justify-center">{nestedContribs.length}</span>{/if}
				</div>
				{#if nested.error}<span class="text-xs text-red-500 truncate" title={nested.error}>{nested.error}</span>{/if}
			</div>
		</div>

		{#if !isCollapsed}
			<div class="flex-1 min-h-0 flex flex-col px-2 overflow-y-auto">
				{#if nested.error}
					<div class="flex flex-col items-center justify-center gap-2 py-6 text-red-500 text-xs">
						<Icon name="lucide:triangle-alert" class="w-5 h-5 opacity-60" />
						<span>{nested.error}</span>
					</div>
				{:else if isLoadingNested}
					<div class="flex items-center justify-center py-8"><div class="w-5 h-5 border-2 border-slate-200 dark:border-slate-700 border-t-violet-600 rounded-full animate-spin"></div></div>
				{:else if nestedContribs.length === 0}
					<div class="flex flex-col items-center justify-center gap-2 py-6 text-slate-500 text-xs">
						<Icon name="lucide:users" class="w-5 h-5 opacity-30" />
						<span>No contributors</span>
					</div>
				{:else}
					<div class="space-y-0.5 pb-2 pt-1">
						{#each nestedContribs as c, ci (`${nested.relPath}:${c.key}:${ci}`)}
							{@const expanded = expandedContributors.has(`${nested.relPath}:${c.key}`)}
							{@const share = nestedTotal > 0 ? Math.round((c.count / nestedTotal) * 100) : 0}
							{@const lastActive = formatRelativeTime(c.lastDate)}
							<div>
								<div
									class="flex items-center gap-2 px-2.5 py-2 rounded-md hover:bg-slate-100 dark:hover:bg-slate-800/60 transition-colors cursor-pointer"
									role="button"
									tabindex="0"
									onclick={() => toggleContributor(c.key, nested)}
									onkeydown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleContributor(c.key, nested); } }}
								>
									<Icon name={expanded ? 'lucide:chevron-down' : 'lucide:chevron-right'} class="w-3 h-3 shrink-0 text-slate-400" />
									<div class="flex-1 min-w-0">
										<div class="flex items-center gap-2 min-w-0">
											<p class="flex-1 text-sm text-slate-700 dark:text-slate-300 truncate">{c.name}</p>
											<span class="text-3xs text-slate-400 shrink-0 tabular-nums">{c.count} commit{c.count === 1 ? '' : 's'}{lastActive ? ` · ${lastActive}` : ''}</span>
										</div>
										<p class="text-xs text-slate-400 dark:text-slate-500 truncate">{c.email}</p>
										<div class="flex items-center gap-2">
											<div class="flex-1 h-1 rounded-full bg-slate-200/70 dark:bg-slate-700/60 overflow-hidden">
												<div class="h-full rounded-full bg-violet-500/70" style="width: {share}%"></div>
											</div>
											<span class="text-3xs text-slate-400 shrink-0 tabular-nums">{share}%</span>
										</div>
									</div>
								</div>
								{#if expanded}
									{@const scopedKey = `${nested.relPath}:${c.key}`}
									{@const list = contributorCommits(scopedKey)}
									{@const listLoading = contributorCommitsCache[scopedKey] === null}
									{@const visible = contributorVisible[scopedKey] ?? CONTRIBUTOR_COMMIT_PAGE_SIZE}
									<div class="ml-5 mb-1 border-l border-slate-200 dark:border-slate-700 pl-2 space-y-0.5">
										{#if listLoading}
											<div class="flex items-center gap-2 py-1.5 text-xs text-slate-400"><div class="w-3 h-3 border border-slate-400 border-t-transparent rounded-full animate-spin"></div><span>Loading commits...</span></div>
										{:else if list.length === 0}
											<div class="py-1.5 text-xs text-slate-400">No commits in the sampled history</div>
										{:else}
											{#each list.slice(0, visible) as commit (commit.hash)}
												{@const commitExpanded = expandedBranchCommits.has(commit.hash)}
												{@const filesState = branchCommitFileState[commit.hash]}
												{@const rel = formatRelativeTime(commit.date)}
												<div>
													<div
														class="flex items-center gap-1.5 w-full px-2 py-1.5 rounded-md hover:bg-slate-100 dark:hover:bg-slate-800/60 transition-colors cursor-pointer"
														role="button"
														tabindex="0"
														onclick={() => toggleBranchCommitExpanded(commit.hash, nested.path)}
														onkeydown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleBranchCommitExpanded(commit.hash, nested.path); } }}
													>
														<Icon name={commitExpanded ? 'lucide:chevron-down' : 'lucide:chevron-right'} class="w-3 h-3 shrink-0 text-slate-400" />
														<div class="flex-1 min-w-0 flex flex-col justify-center overflow-hidden">
															<div class="flex min-w-0 items-center gap-2">
																<span class="flex-1 min-w-0 text-sm text-slate-700 dark:text-slate-300 leading-tight truncate" title={commit.message}>{commit.message}</span>
															</div>
															<div class="flex min-w-0 items-center gap-1.5 mt-0.5">
																<button type="button" class="font-mono text-xs text-violet-600 dark:text-violet-400 hover:text-violet-800 dark:hover:text-violet-300 bg-transparent border-none cursor-pointer p-0 shrink-0 transition-colors" onclick={(e) => copyCommitHash(commit.hash, e)} title="Copy commit hash">{commit.hashShort}</button>
																{#if rel}<span class="text-3xs text-slate-400 shrink-0 whitespace-nowrap">{rel}</span>{/if}
															</div>
														</div>
													</div>
													{#if commitExpanded}
														<div class="ml-5 mb-1 border-l border-slate-200 dark:border-slate-700 pl-2 space-y-0.5">
															{#if filesState?.isLoading && filesState.files.length === 0}
																<div class="flex items-center gap-2 py-1.5 text-xs text-slate-400"><div class="w-3 h-3 border border-slate-400 border-t-transparent rounded-full animate-spin"></div><span>Loading files...</span></div>
															{:else if !filesState || filesState.files.length === 0}
																<div class="py-1.5 text-xs text-slate-400">No files</div>
															{:else}
																{#each filesState.files as file (`${commit.hash}:${file.oldPath}:${file.newPath}`)}
																	{@const filePath = file.newPath || file.oldPath}
																	{@const fileParts = splitPath(filePath)}
																	<button type="button" class="group/file flex items-center gap-2 w-full px-2 py-1.5 rounded-md text-left hover:bg-slate-100 dark:hover:bg-slate-800/60 transition-colors bg-transparent border-none cursor-pointer" onclick={() => viewCommitFileDiff(file, 0, commit.hash)} title={filePath}><Icon name={getFileIcon(fileParts.fileName) as IconName} class="w-4 h-4 shrink-0" /><PathLabel path={filePath} nameClass="text-slate-600 dark:text-slate-300" /><span class="w-4 text-center text-sm font-bold {getGitStatusColor(file.status)} shrink-0">{getGitStatusLabel(file.status)}</span></button>
																{/each}
															{/if}
														</div>
													{/if}
												</div>
											{/each}
											{#if visible < list.length}
												<button type="button" class="flex items-center justify-center gap-2 w-full px-2 py-1.5 text-xs rounded-md text-slate-500 hover:text-violet-500 hover:bg-slate-100 dark:hover:bg-slate-800/60 transition-colors bg-transparent border-none cursor-pointer" onclick={() => { const sk = `${nested.relPath}:${c.key}`; contributorVisible = { ...contributorVisible, [sk]: (contributorVisible[sk] ?? CONTRIBUTOR_COMMIT_PAGE_SIZE) + CONTRIBUTOR_COMMIT_PAGE_SIZE }; }}><span>Load more ({list.length - visible})</span></button>
											{/if}
										{/if}
									</div>
								{/if}
							</div>
						{/each}
					</div>
				{/if}
			</div>
		{/if}
	</div>
{/snippet}

<!-- Tab Bar Snippet -->
{#snippet tabBar()}
	{#if openTabs.length > 0}
		<div class="flex items-stretch border-b border-slate-200 dark:border-slate-700 bg-slate-50/80 dark:bg-slate-800/50 flex-shrink-0">
			<div class="flex items-center overflow-x-auto flex-1 min-w-0">
				{#each openTabs as tab, index (tab.id)}
					{@const isActive = tab.id === activeTabId}
					{@const isDragOver = dragOverIndex === index && dragSrcIndex !== null && dragSrcIndex !== index}
					<div
						class="flex items-center gap-1.5 pl-3 pr-2 py-2 text-xs border-r border-slate-200/50 dark:border-slate-700/50 whitespace-nowrap transition-colors flex-shrink-0 cursor-pointer {isActive
							? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100'
							: 'text-slate-500 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800 hover:text-slate-700 dark:hover:text-slate-300'} {isDragOver ? 'ring-2 ring-violet-500/40 ring-inset' : ''}"
						draggable="true"
						ondragstart={(e) => onTabDragStart(e, index)}
						ondragover={(e) => onTabDragOver(e, index)}
						ondragleave={onTabDragLeave}
						ondrop={(e) => onTabDrop(e, index)}
						ondragend={onTabDragEnd}
						onclick={() => selectTab(tab.id)}
					>
						<Icon name={getFileIcon(tab.fileName) as IconName} class="w-3.5 h-3.5 flex-shrink-0" />
						<span class="truncate max-w-28">{tab.fileName}</span>
						{#if tab.isLoading}
							<div class="w-2 h-2 border border-slate-400 border-t-transparent rounded-full animate-spin flex-shrink-0"></div>
						{:else if tab.status}
							<span class="text-xs font-bold {getGitStatusColor(tab.status)} flex-shrink-0">{getGitStatusLabel(tab.status)}</span>
						{/if}
						<button
							class="flex p-0.5 hover:bg-slate-200 dark:hover:bg-slate-700 rounded flex-shrink-0 opacity-60 hover:opacity-100"
							onclick={(e) => { e.stopPropagation(); closeTab(tab.id); }}
							title="Close tab"
						>
							<Icon name="lucide:x" class="w-3 h-3" />
						</button>
					</div>
				{/each}
			</div>
			{#if activeTabWebUrl}
				<a
					href={activeTabWebUrl}
					target="_blank"
					rel="noopener noreferrer"
					class="flex items-center justify-center px-2.5 border-l border-slate-200/50 dark:border-slate-700/50 text-slate-400 hover:text-slate-700 dark:hover:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors flex-shrink-0"
					title="Open this file on {gitHostingStore.providerName ?? 'the web'}"
				>
					<Icon name="lucide:external-link" class="w-3.5 h-3.5" />
				</a>
			{/if}
			<button
				type="button"
				class="flex items-center justify-center px-2.5 border-l border-slate-200/50 dark:border-slate-700/50 text-slate-400 hover:text-slate-700 dark:hover:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors bg-transparent cursor-pointer flex-shrink-0"
				onclick={closeAllTabs}
				title="Close all tabs"
			>
				<Icon name="lucide:x" class="w-3.5 h-3.5" />
			</button>
		</div>
	{/if}
{/snippet}

<!-- View tabs snippet (always visible, even in single-column diff mode) -->
{#snippet viewTabBar()}
	<!--
		Four tabs and a ⋯ menu, never five labels squeezed into "Chan…". The bar
		is a container: wide enough, each tab shows its name; narrower, its icon
		(with the name in the tooltip). Tags, Stash and Contributors are reached
		less often than the rest, so they sit behind ⋯ rather than in a fifth tab.
	-->
	<div class="@container relative flex border-b border-slate-200 dark:border-slate-700">
		{#each viewTabs as tab (tab.id)}
			{@const isActive = activeView === tab.id}
			{@const isHost = tab.id === 'host'}
			<!-- Every tab flips together at one width: all names, or all icons.
			     As icons each tab is the same width, ⋯ included, and the badge
			     sits on the icon's corner so it cannot push the icon off centre. -->
			<button
				type="button"
				class="relative flex-1 min-w-0 flex items-center justify-center gap-1.5 px-2 py-2 text-xs font-medium transition-colors {isActive
					? 'text-violet-600 dark:text-violet-400'
					: 'text-slate-500 dark:text-slate-400 hover:text-slate-700 dark:hover:text-slate-300'}"
				onclick={() => switchToView(tab.id)}
				title={isHost && gitHostingStore.repo ? `${tab.label} · ${gitHostingStore.repo.home.locator}` : tab.label}
				aria-label={tab.label}
			>
				<span class="relative flex @[26rem]:hidden">
					{#if isHost && gitHostingStore.provider}
						<ProviderMark provider={gitHostingStore.provider} size="w-4 h-4" />
					{:else}
						<Icon name={tab.icon} class="w-4 h-4" />
					{/if}
					{#if tab.badge}
						<span class="absolute -top-1.5 left-3 min-w-3.5 h-3.5 px-0.5 rounded-full bg-violet-500 text-white text-2xs leading-none font-semibold flex items-center justify-center">{tab.badge > 99 ? '99+' : tab.badge}</span>
					{/if}
				</span>
				<span class="hidden @[26rem]:flex items-center gap-1.5 min-w-0">
					{#if isHost && gitHostingStore.provider}<ProviderMark provider={gitHostingStore.provider} size="w-3.5 h-3.5" />{/if}
					<span class="whitespace-nowrap">{tab.label}</span>
					{#if tab.badge}
						<span class="min-w-4 h-4 px-1 rounded-full bg-violet-500/15 dark:bg-violet-500/25 text-3xs font-semibold flex items-center justify-center">{tab.badge}</span>
					{/if}
				</span>
				{#if isActive}
					<span class="absolute bottom-0 inset-x-0 h-px bg-violet-600 dark:bg-violet-400"></span>
				{/if}
			</button>
		{/each}
		<div class="relative flex flex-1 @[26rem]:flex-none" use:clickOutside={() => (showMoreViewMenu = false)}>
			<button
				type="button"
				class="relative flex flex-1 items-center justify-center h-full px-3 transition-colors {activeView === 'more'
					? 'text-violet-600 dark:text-violet-400'
					: 'text-slate-500 dark:text-slate-400 hover:text-slate-700 dark:hover:text-slate-300'}"
				onclick={() => (showMoreViewMenu = !showMoreViewMenu)}
				title="Tags, stash and contributors"
				aria-label="More views"
				aria-expanded={showMoreViewMenu}
			>
				<Icon name="lucide:ellipsis" class="w-4 h-4" />
				{#if activeView === 'more'}
					<span class="absolute bottom-0 inset-x-0 h-px bg-violet-600 dark:bg-violet-400"></span>
				{/if}
			</button>
			{#if showMoreViewMenu}
				<MenuSurface width="w-44" class="py-1" label="More views" onClose={() => (showMoreViewMenu = false)}>
					{#each MORE_VIEWS as entry (entry.id)}
						{@const current = activeView === 'more' && moreSubTab === entry.id}
						<button
							type="button"
							class="flex items-center gap-2 w-full px-3 py-1.5 text-xs text-left bg-transparent border-none cursor-pointer {current ? 'text-violet-600 dark:text-violet-400' : 'text-slate-700 dark:text-slate-300'} hover:bg-violet-500/10"
							onclick={() => { moreSubTab = entry.id; switchToView('more'); showMoreViewMenu = false; }}
						>
							<Icon name={entry.icon} class="w-3.5 h-3.5" />
							<span class="flex-1">{entry.label}</span>
							{#if entry.id === 'tags' && tags.length > 0}<span class="text-3xs text-slate-400">{tags.length}</span>{/if}
							{#if entry.id === 'stash' && stashEntries.length > 0}<span class="text-3xs text-slate-400">{stashEntries.length}</span>{/if}
						</button>
					{/each}
				</MenuSurface>
			{/if}
		</div>
	</div>
{/snippet}

<!-- Changes list snippet -->
{#snippet changesList()}
	{#if activeView === 'changes'}
		<div class="flex-1 flex flex-col min-h-0 overflow-hidden">
		{#if operationState && (operationState.operation || operationState.stashConflict)}
			<!-- The panel already knew about this state; it just never said so.
				Without the banner a stalled rebase reads as broken buttons. -->
			<div class="pt-2">
				<GitOperationBanner
					state={operationState}
					busy={!!busyReason('isResolving')}
					onContinue={() => void runOperationAction('continue')}
					onSkip={() => void runOperationAction('skip')}
					onAbort={() => confirmAbortOperation(operationState!)}
					onResolve={mainConflictedFiles.length > 0
						? () => openConflictResolver(mainConflictedFiles[0].path)
						: undefined}
				/>
			</div>
		{/if}

		{#if pushTargetDiffers && pushTarget}
			<!-- Only rendered when the destination is surprising. A fork PR checked
				out for review tracks the contributor's repository, not this one, and
				the panel used to give no sign of that at all. -->
			<div class="px-2 pt-2">
				<div
					class="flex items-start gap-2 rounded-lg border border-sky-400/40 bg-sky-500/10 px-2.5 py-1.5 dark:border-sky-500/40"
				>
					<Icon name="lucide:arrow-up-from-line" class="mt-0.5 w-3.5 h-3.5 shrink-0 text-sky-600 dark:text-sky-400" />
					<div class="min-w-0 flex-1">
						<!-- The destination goes on its own line and wraps: a fork URL is far
							wider than this dock, and truncating it hid the branch — the one part
							that says where the commits land. -->
						<div class="text-3xs text-sky-700/90 dark:text-sky-300/90">Pushes to</div>
						<div
							class="font-mono text-3xs font-semibold break-all text-sky-800 dark:text-sky-100"
							title={describePushTarget(pushTarget)}
						>
							{describePushTarget(pushTarget)}
						</div>
						{#if pushTarget.isUrl}
							<div class="text-3xs text-sky-700/80 dark:text-sky-300/80">
								a remote URL, not <span class="font-mono">{selectedRemote}</span>
							</div>
						{/if}
					</div>
					<button
						type="button"
						class="mt-0.5 shrink-0 cursor-pointer rounded-md border-none bg-sky-500/15 px-2 py-0.5 text-3xs font-semibold text-sky-800 transition-colors hover:bg-sky-500/25 dark:text-sky-100"
						onclick={openUpstreamModal}
						title="Change which remote branch this branch tracks"
					>
						Change
					</button>
				</div>
			</div>
		{/if}

		<!-- Commit form -->
		<CommitForm
			stagedCount={mainStagedFiles.length}
			{isCommitting}
			onCommit={handleCommit}
			hasRemotes={remotes.length > 0}
			{selectedRemote}
			currentBranch={branchInfo?.current}
			branchAhead={branchInfo?.ahead ?? 0}
			branchBehind={branchInfo?.behind ?? 0}
			{isPushing}
			{isPulling}
			{isMoreBusy}
			{repoBusy}
			{repoBusyReason}
			pushDestination={pushDestinationLabel}
			onCreateBranch={createBranch}
			onPush={() => handlePush()}
			onPull={() => handlePull()}
			onMoreAction={(action, options) => handleMoreAction(action, options)}
			repoOperation={branchInfo?.operation ?? null}
			repoDetached={Boolean(branchInfo?.detached)}
			hasPackageJson={Boolean(branchInfo?.hasPackageJson)}
			hasSubmodules={Boolean(branchInfo?.hasSubmodules)}
		/>

		{#if remotes.length === 0 && branchInfo && !branchInfo.operation}
			<!-- A repository on no server yet. One click to put it on one, instead
				of creating it in a browser and pasting its URL into Add Remote. -->
			<div class="px-2 pb-2">
				<div class="flex items-center gap-2.5 rounded-lg border border-violet-500/30 bg-violet-500/5 px-2.5 py-2">
					<Icon name="lucide:cloud-upload" class="w-4 h-4 shrink-0 text-violet-600 dark:text-violet-400" />
					<div class="flex-1 min-w-0">
						<div class="text-xs font-semibold text-slate-800 dark:text-slate-100">Publish this repository</div>
						<div class="text-3xs text-slate-500">
							{gitHostingStore.publishAccounts.length > 0
								? `Create it on ${[...new Set(gitHostingStore.publishAccounts.map((account) => account.providerName))].join(' or ')} and push.`
								: 'Connect GitHub, GitLab or another service to create the repository and push.'}
						</div>
					</div>
					<button
						type="button"
						class="shrink-0 cursor-pointer rounded-md border-none bg-violet-600 px-2.5 py-1 text-3xs font-semibold text-white hover:bg-violet-700"
						onclick={() => (gitHostingStore.publishAccounts.length > 0 ? (showPublishModal = true) : openHostConnect({ onConnected: () => (showPublishModal = true) }))}
					>
						{gitHostingStore.publishAccounts.length > 0 ? 'Publish' : 'Connect'}
					</button>
				</div>
			</div>
		{:else if gitHostingStore.hasItems && branchInfo?.current && !branchInfo.detached}
			{@const branchPr = gitHostingStore.branchPrs[branchInfo.current]}
			{#if branchPr}
				<div class="px-2 pb-2">
					<button
						type="button"
						class="flex w-full items-center gap-2 rounded-lg border border-green-500/30 bg-green-500/5 px-2.5 py-1.5 text-left cursor-pointer hover:bg-green-500/10"
						onclick={() => openHostItem(branchPr)}
						title={branchPr.title}
					>
						<Icon name="lucide:git-pull-request" class="w-3.5 h-3.5 shrink-0 text-green-600 dark:text-green-400" />
						<span class="flex-1 min-w-0 truncate text-xs text-slate-700 dark:text-slate-200"><span class="font-mono">#{branchPr.identifier}</span> {branchPr.title}</span>
						<Icon name="lucide:chevron-right" class="w-3.5 h-3.5 shrink-0 text-slate-400" />
					</button>
				</div>
			{:else if headIsPushed() && branchInfo.current !== gitHostingStore.repo?.home.defaultBranch && (branchInfo.ahead ?? 0) === 0}
				<div class="px-2 pb-2">
					<button
						type="button"
						class="flex w-full items-center gap-2 rounded-lg border border-dashed border-slate-300 dark:border-slate-600 bg-transparent px-2.5 py-1.5 text-left text-xs text-slate-600 dark:text-slate-300 cursor-pointer hover:border-violet-400 hover:text-violet-600"
						onclick={openCreatePullRequest}
					>
						<Icon name="lucide:git-pull-request-create" class="w-3.5 h-3.5 shrink-0" />
						<span class="flex-1">Open a {gitHostingStore.prNoun.long} for <span class="font-mono">{branchInfo.current}</span></span>
					</button>
				</div>
			{/if}
		{/if}

		<!-- Main repo changes -->
		<div
			class="overflow-y-auto px-1 min-h-0"
			class:flex-none={mainChangesHeight !== undefined}
			class:flex-1={mainChangesHeight === undefined}
			style:height={mainChangesHeight ? `${mainChangesHeight}px` : undefined}
			style:max-height={mainChangesHeight ? `${mainChangesHeight}px` : undefined}
		>
			{#if mainConflictedFiles.length > 0}
				<ChangesSection
					title="Conflicts"
					icon="lucide:triangle-alert"
					files={mainConflictedFiles}
					section="conflicted"
					activeFilePath={activeTab?.filePath ?? null}
					activeSection={activeTab?.section ?? null}
					onViewDiff={viewDiff}
					onResolve={openConflictResolver}
				/>
			{/if}

			<ChangesSection
				title="Staged Changes"
				icon="lucide:circle-check"
				files={mainStagedFiles}
				section="staged"
				activeFilePath={activeTab?.filePath ?? null}
				activeSection={activeTab?.section ?? null}
				onUnstage={unstageFile}
				onUnstageAll={unstageAll}
				onIgnored={(path) => void handlePathIgnored(path)}
				onStash={() => openStashPrompt('staged')}
				onViewDiff={viewDiff}
				busy={ops.isStaging}
				blockedReason={busyReason('isStaging')}
			/>

			<!--
				No `onStash` here on purpose. Unlike `--staged`, Git has no
				`--unstaged` flag, so stashing only the Changes (working-tree)
				section would mean stashing by pathspec — which works per file,
				not per hunk. For partially staged files that would also pull in
				the staged hunks, making the result inconsistent with what the
				user sees. Doing it precisely needs layered index manipulation
				that is risky and demands thorough testing, so it's deferred.
			-->
			<ChangesSection
				title="Changes"
				icon="lucide:file-pen"
				files={mainAllChanges}
				section="unstaged"
				activeFilePath={activeTab?.filePath ?? null}
				activeSection={activeTab?.section ?? null}
				onStage={stageFile}
				onStageAll={stageAll}
				onDiscard={discardFile}
				onDiscardAll={discardAll}
				onIgnored={(path) => void handlePathIgnored(path)}
				onViewDiff={viewDiff}
				busy={ops.isStaging}
				blockedReason={busyReason('isStaging')}
			/>

			{#if mainStagedFiles.length === 0 && mainAllChanges.length === 0 && mainConflictedFiles.length === 0 && !isLoading && !(branchInfo?.nested?.length)}
				<div class="flex flex-col items-center justify-center gap-2 py-8 text-slate-500 text-xs">
					<Icon name="lucide:circle-check" class="w-6 h-6 opacity-30" />
					<span>Working tree clean</span>
				</div>
			{/if}
		</div>

		<!-- Nested repo changes -->
		{#if branchInfo?.nested && branchInfo.nested.length > 0}
			{#each branchInfo.nested as nested (nested.path)}
				{@render nestedChangesBlock(nested)}
			{/each}
		{/if}
		</div>
	{:else if activeView === 'log'}
		{#if selectedCommit}
			<CommitFileList
				commitHash={selectedCommit.hash}
				commitHashShort={selectedCommit.hashShort}
				commitMessage={selectedCommit.message}
				commitBody={selectedCommit.body}
				commitAuthor={selectedCommit.author}
				files={selectedCommit.files}
				isLoading={selectedCommit.isLoading}
				activeFilePath={activeTab?.filePath ?? null}
				onBack={backToCommitList}
				onViewFile={viewCommitFileDiff}
			/>
		{:else}
			<div class="flex-1 flex flex-col min-h-0">
				<!-- History search & filter bar -->
				<div class="px-2 pt-2 pb-2 space-y-2 flex-shrink-0 border-b border-slate-200/50 dark:border-slate-800/50 bg-white/50 dark:bg-slate-900/50">
					<div class="flex items-center gap-2">
						<!-- h-8, the same as the filter button beside it. -->
						<div class="flex-1"><SearchField bind:value={historySearchQuery} placeholder="Search commits, author, hash..." /></div>
						<div class="relative" use:clickOutside={() => (showHistoryFilterMenu = false)}>
							<button
								type="button"
								class="relative flex items-center justify-center w-8 h-8 shrink-0 rounded-lg border transition-colors cursor-pointer {hasHistoryFilter ? 'bg-violet-500/10 border-violet-500/30 text-violet-600 dark:text-violet-400' : 'bg-white dark:bg-slate-800 border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-700'}"
								onclick={() => (showHistoryFilterMenu = !showHistoryFilterMenu)}
								title="Filter history"
								aria-label="Filter history"
							>
								<Icon name="lucide:list-filter" class="w-3.5 h-3.5" />
								{#if hasHistoryFilter}
									<span class="absolute -top-0.5 -right-0.5 w-2 h-2 rounded-full bg-violet-600 dark:bg-violet-400"></span>
								{/if}
							</button>
							{#if showHistoryFilterMenu}
								<!-- Floating (fixed, measured), like the host view's filters:
								     an absolute panel was clipped by the list it sits over. -->
								<MenuSurface width="w-64" class="p-3 space-y-3" onClose={() => (showHistoryFilterMenu = false)} label="Filter history">
									<div class="space-y-1">
										<label class="flex text-3xs font-semibold text-slate-500 dark:text-slate-400 uppercase tracking-wide">Author</label>
										<select
											value={historyAuthorFilter}
											onchange={(e) => (historyAuthorFilter = e.currentTarget.value)}
											class="w-full px-2.5 py-1.5 text-xs bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md text-slate-900 dark:text-slate-100 outline-none focus:border-violet-500/40"
										>
											<option value="all">All authors</option>
											{#each historyAuthors as author (author)}
												<option value={author}>{author}</option>
											{/each}
										</select>
									</div>
									<div class="space-y-1">
										<label class="flex text-3xs font-semibold text-slate-500 dark:text-slate-400 uppercase tracking-wide">Branch</label>
										<select
											value={historyBranchFilter}
											onchange={(e) => (historyBranchFilter = e.currentTarget.value)}
											class="w-full px-2.5 py-1.5 text-xs bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md text-slate-900 dark:text-slate-100 outline-none focus:border-violet-500/40"
										>
											<option value="current">Current branch ({branchInfo?.current ?? 'HEAD'})</option>
											<option value="all">All branches</option>
											{#each historyBranchOptions as bName (bName)}
												<option value={bName}>{bName}</option>
											{/each}
										</select>
									</div>
									<div class="space-y-1">
										<div class="flex items-center gap-2">
											<span class="flex text-3xs font-semibold text-slate-500 dark:text-slate-400 uppercase tracking-wide">Date range</span>
											{#if historyDateFrom || historyDateTo}
												<button type="button" class="ml-auto text-3xs font-medium text-violet-600 dark:text-violet-400 hover:text-violet-700 dark:hover:text-violet-300 bg-transparent border-none cursor-pointer p-0" onclick={() => { historyDateFrom = ''; historyDateTo = ''; }}>Reset</button>
											{/if}
										</div>
										<div class="flex items-center gap-1.5">
											<input
												type="date"
												aria-label="From date"
												bind:value={historyDateFrom}
												max={historyDateTo || undefined}
												class="field flex-1"
											/>
											<span class="text-3xs text-slate-400 shrink-0">to</span>
											<input
												type="date"
												aria-label="To date"
												bind:value={historyDateTo}
												min={historyDateFrom || undefined}
												class="field flex-1"
											/>
										</div>
									</div>
									{#if hasHistoryFilter}
										<button type="button" class="w-full px-2.5 py-1.5 text-xs font-medium rounded-md bg-slate-100 dark:bg-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-600 transition-colors cursor-pointer border-none" onclick={clearHistoryFilters}>
											Clear filters
										</button>
									{/if}
								</MenuSurface>
							{/if}
						</div>
					</div>
					{#if hasHistoryFilter}
						<div class="flex items-center gap-2 text-3xs text-slate-500 dark:text-slate-400">
							<span>{filteredCommits.length} of {commits.length} scanned{logTotal > commits.length ? ` · ${logTotal} total` : ''}</span>
							{#if historyBranchFilter !== 'current'}<span class="truncate">· {historyBranchFilter === 'all' ? 'all branches' : historyBranchFilter}</span>{/if}
							{#if historyScanCapped}<span class="text-amber-600 dark:text-amber-500">· scan limit reached</span>{/if}
							<button type="button" class="ml-auto shrink-0 text-violet-600 dark:text-violet-400 hover:text-violet-700 dark:hover:text-violet-300 bg-transparent border-none cursor-pointer p-0 text-3xs font-medium" onclick={clearHistoryFilters}>Clear</button>
						</div>
					{/if}
				</div>
				<div
					class="min-h-0 flex flex-col"
					class:flex-none={mainLogHeight !== undefined}
					class:flex-auto={mainLogHeight === undefined}
					style:height={mainLogHeight ? `${mainLogHeight}px` : undefined}
					style:max-height={mainLogHeight ? `${mainLogHeight}px` : undefined}
				>
					{#if commits.length > 0 && filteredCommits.length === 0}
						<div class="flex flex-col items-center justify-center gap-2 py-8 text-slate-500 text-xs">
							<Icon name="lucide:search-x" class="w-6 h-6 opacity-30" />
							<span>{historyScanning ? 'Searching earlier commits…' : 'No commits match your filters'}</span>
							{#if logHasMore && !historyScanning && !isLogLoading}
								<button type="button" class="px-3 py-1.5 text-xs font-medium rounded-md bg-violet-600 text-white hover:bg-violet-700 transition-colors cursor-pointer border-none" onclick={loadMoreLog}>
									Load more
								</button>
							{/if}
							<button type="button" class="text-xs font-medium text-violet-600 dark:text-violet-400 hover:text-violet-700 dark:hover:text-violet-300 bg-transparent border-none cursor-pointer p-0" onclick={clearHistoryFilters}>Clear filters</button>
						</div>
					{:else}
						<GitLog
							commits={filteredCommits}
							originalCommits={commits}
							searchQuery={historySearchTerm}
							isLoading={isLogLoading}
							hasMore={logHasMore}
							activeHash={activeTab?.commitHash ?? null}
							onLoadMore={() => loadLog()}
							onViewCommit={viewCommitDiff}
							onCheckoutCommit={checkoutCommit}
							isCheckingOut={ops.isBranching}
							getRemoteCommitUrl={remoteCommitUrl}
							ciStatuses={gitHostingStore.ci}
						/>
					{/if}
				</div>
				{#if branchInfo?.nested && branchInfo.nested.length > 0}
					{#each branchInfo.nested as nested (nested.path)}
						{@render nestedLogBlock(nested)}
					{/each}
				{/if}
			</div>
		{/if}
	{:else if activeView === 'branches'}
		<!-- Branches View -->
		<div class="flex-1 flex flex-col pt-2 min-h-0">
			<div class="flex items-center gap-1 px-2 pb-2 flex-shrink-0">
				<button type="button" class="shrink-0 whitespace-nowrap px-2.5 py-1 text-xs font-medium rounded-md transition-colors cursor-pointer border-none {branchesSubTab === 'local' ? 'bg-violet-500/10 text-violet-600' : 'bg-transparent text-slate-500 hover:text-slate-700 dark:hover:text-slate-300'}" onclick={() => setBranchesSubTab('local')}>Local ({filteredLocalBranches.length})</button>
				<button type="button" class="shrink-0 whitespace-nowrap px-2.5 py-1 text-xs font-medium rounded-md transition-colors cursor-pointer border-none {branchesSubTab === 'remote' ? 'bg-violet-500/10 text-violet-600' : 'bg-transparent text-slate-500 hover:text-slate-700 dark:hover:text-slate-300'}" onclick={() => setBranchesSubTab('remote')}>Remote ({filteredRemoteBranches.length})</button>
			</div>
			<div class="px-2 pb-2 flex-shrink-0">
				<div class="flex items-center gap-2">
					<div class="min-w-0 flex-1"><SearchField bind:value={branchesSearchQuery} placeholder="Search branches..." /></div>
					{#if branchSelectionMode}
						<div class="flex h-9 pointer-coarse:h-10 shrink-0 items-center gap-x-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/60 px-2">
							<input
								type="checkbox"
								bind:this={selectAllBranchesEl}
								checked={allVisibleBranchesSelected}
								onchange={toggleAllVisibleBranches}
								disabled={visibleBranchSelectionTotal === 0}
								aria-label={branchesSubTab === 'local' ? 'Select all local branches' : 'Select all remote branches'}
								title="Select all / clear all visible branches"
							/>
							<span class="shrink-0 px-1 text-xs font-semibold text-slate-600 dark:text-slate-300 tabular-nums" aria-live="polite" title="{visibleBranchSelectionCount} of {visibleBranchSelectionTotal} selected">{visibleBranchSelectionCount}/{visibleBranchSelectionTotal}</span>
							<div class="ml-auto flex shrink-0 items-center gap-0.5">
								<button
									type="button"
									class="flex h-7 w-7 items-center justify-center rounded-md border-none bg-transparent text-slate-400 transition-all duration-150 hover:bg-violet-500/10 hover:text-slate-700 dark:hover:text-slate-200 disabled:pointer-events-none disabled:opacity-40 cursor-pointer"
									onclick={() => branchesSubTab === 'local' ? deleteBranchesWithUpstream(selectedBranchNames) : confirmDeleteRemoteBranches(selectedRemoteBranches)}
									disabled={visibleBranchSelectionCount === 0 || !!busyReason('isBranching')}
									aria-label={branchesSubTab === 'local' ? 'Delete selected local branches' : 'Delete selected remote branches'}
									title={branchesSubTab === 'local' ? 'Delete selected local branches' : 'Delete selected remote branches'}
								>
									<Icon name="lucide:trash-2" class="w-4 h-4" />
								</button>
								<button
									type="button"
									class="flex h-7 w-7 items-center justify-center rounded-md border-none bg-transparent text-slate-400 transition-all duration-150 hover:bg-violet-500/10 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer"
									onclick={cancelBranchSelection}
									aria-label="Close branch selection"
									title="Close branch selection"
								>
									<Icon name="lucide:x" class="w-4 h-4" />
								</button>
							</div>
						</div>
					{:else if branchesSubTab === 'local' ? visibleLocalBranchNames.length > 0 : visibleRemoteBranchTargets.length > 0}
						<button type="button" aria-label="Select branches" title="Select branches" class="flex items-center justify-center w-9 h-9 pointer-coarse:w-10 pointer-coarse:h-10 shrink-0 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500/30 transition-colors cursor-pointer" onclick={startBranchSelection}><Icon name="lucide:list-checks" class="w-3.5 h-3.5" /></button>
					{/if}
				</div>
			</div>
			<div class="flex-1 flex flex-col min-h-0">
				{#if branchesSubTab === 'local'}
					<div class="flex-1 flex flex-col min-h-0">
						<div class="px-2 pb-2 flex-shrink-0">
							{#if showCreateBranchForm}
								<div class="p-2.5 bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-slate-700 rounded-lg space-y-2">
								<input type="text" bind:value={newBranchName} placeholder="New branch name..." class="field" onkeydown={(e) => e.key === 'Enter' && handleCreateBranchFromForm()} autofocus />
								<div class="flex gap-1.5">
									<button type="button" class="flex-1 px-3 py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer border-none {newBranchName.trim() ? 'bg-violet-600 text-white hover:bg-violet-700' : 'bg-slate-200 dark:bg-slate-700 text-slate-400 dark:text-slate-500 cursor-not-allowed'}" onclick={handleCreateBranchFromForm} disabled={!newBranchName.trim()}>Create Branch</button>
									<button type="button" class="px-3 py-1.5 text-xs font-medium bg-transparent border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-400 rounded-md hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer" onclick={() => { showCreateBranchForm = false; newBranchName = ''; }}>Cancel</button>
								</div>
							</div>
						{:else}
							<button type="button" class="flex items-center justify-center gap-2 w-full py-2 px-3 border border-dashed border-slate-300 dark:border-slate-600 rounded-lg text-xs text-slate-500 hover:text-violet-600 hover:border-violet-400 transition-colors cursor-pointer bg-transparent" onclick={() => showCreateBranchForm = true}><Icon name="lucide:plus" class="w-3.5 h-3.5" /><span>Create New Branch</span></button>
						{/if}
					</div>
						<div
							class="min-h-0 overflow-y-auto px-2"
							class:flex-none={mainBranchesHeight !== undefined}
							class:flex-auto={mainBranchesHeight === undefined}
							style:height={mainBranchesHeight ? `${mainBranchesHeight}px` : undefined}
							style:max-height={mainBranchesHeight ? `${mainBranchesHeight}px` : undefined}
						>
						{#if !branchInfo}
							<div class="flex items-center justify-center py-8"><div class="w-5 h-5 border-2 border-slate-200 dark:border-slate-700 border-t-violet-600 rounded-full animate-spin"></div></div>
						{:else if filteredLocalBranches.length === 0}
							<div class="flex flex-col items-center justify-center gap-2 py-8 text-slate-500 text-xs"><Icon name="lucide:git-branch" class="w-6 h-6 opacity-30" /><span>{branchesSearchQuery ? 'No branches match your search' : 'No branches'}</span></div>
						{:else}
							<div class="space-y-0.5">
								{#each filteredLocalBranches as branch (branch.name)}
									{@const upstreamName = getBranchUpstreamLabel(branch)}
									{@const isExpanded = expandedBranches.has(branch.name)}
									{@const isSelected = selectedBranchNames.includes(branch.name)}
									{@const commitState = branchCommitState[branch.name]}
									{@const branchRelativeDate = formatRelativeTime(branch.lastCommitDate)}
									<div>
										<div
											class="group flex items-center gap-1.5 pl-1.5 pr-2.5 py-1.5 rounded-md transition-colors border cursor-pointer select-none {branchSelectionMode && !branch.isCurrent && isSelected ? 'bg-violet-500/10 border-violet-500/20 text-violet-700 dark:text-violet-300' : branch.isCurrent && !branchSelectionMode ? 'bg-violet-500/10 border-violet-500/20 text-violet-700 dark:text-violet-300' : 'border-transparent hover:bg-slate-100 dark:hover:bg-slate-800/60 text-slate-700 dark:text-slate-300'}"
											role="button"
											tabindex="0"
											aria-pressed={branchSelectionMode && !branch.isCurrent ? isSelected : undefined}
											onclick={() => branchSelectionMode && !branch.isCurrent ? toggleSelectedBranch(branch.name) : toggleBranchExpanded(branch.name)}
											oncontextmenu={(e) => rowContextMenu(e, localBranchActions(branch), branch.name)}
											onkeydown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); branchSelectionMode && !branch.isCurrent ? toggleSelectedBranch(branch.name) : toggleBranchExpanded(branch.name); } }}
										>
										{#if branchSelectionMode && !branch.isCurrent}
											<input type="checkbox" checked={isSelected} onclick={(event) => event.stopPropagation()} onchange={() => toggleSelectedBranch(branch.name)} onkeydown={(event) => event.stopPropagation()} aria-label="Select branch {branch.name}" />
										{:else}
											<Icon name={isExpanded ? 'lucide:chevron-down' : 'lucide:chevron-right'} class="w-3.5 h-3.5 shrink-0 {branch.isCurrent ? 'text-violet-500' : 'text-slate-400'}" />
										{/if}
											<div class="flex-1 min-w-0 flex flex-col justify-center overflow-hidden">
												<span class="text-sm text-slate-900 dark:text-slate-100 leading-tight truncate" title={branch.name}>{branch.name}</span>
												<!-- Everything but the name lives on this line: on a narrow panel a
												     badge beside the name squeezed the name out entirely. -->
												<div class="flex min-w-0 items-center gap-1.5 mt-0.5 text-xs text-slate-500 leading-tight">
													{#if gitHostingStore.branchPrs[branch.name]}
														{@const pr = gitHostingStore.branchPrs[branch.name]}
														<button type="button" class="shrink-0 inline-flex items-center gap-0.5 px-1 rounded text-3xs font-semibold font-mono border-none cursor-pointer bg-green-500/10 text-green-700 dark:text-green-400 hover:bg-green-500/20" onclick={(e) => { e.stopPropagation(); openHostItem(pr); }} title={pr.title}><Icon name="lucide:git-pull-request" class="w-3 h-3" />#{pr.identifier}</button>
													{:else if pushedBranchNames.has(branch.name) && gitHostingStore.repo?.home.defaultBranch && branch.name !== gitHostingStore.repo.home.defaultBranch && gitHostingStore.link('compare')}
														<a href={gitHostingStore.link('compare', { base: gitHostingStore.repo.home.defaultBranch, head: branch.name })} target="_blank" rel="noopener noreferrer" class="shrink-0 flex items-center text-slate-400 hover:text-violet-500" onclick={(e) => e.stopPropagation()} title="Compare with {gitHostingStore.repo.home.defaultBranch} on {gitHostingStore.providerName}"><Icon name="lucide:git-compare-arrows" class="w-3 h-3" /></a>
													{/if}
													{#if branch.ahead > 0}<span class="shrink-0" title="{branch.ahead} ahead">↑{branch.ahead}</span>{/if}
													{#if branch.behind > 0}<span class="shrink-0" title="{branch.behind} behind">↓{branch.behind}</span>{/if}
													{#if branch.lastCommit}<span class="shrink-0">{branch.lastCommit}</span>{/if}
													{#if branchRelativeDate}<span class="shrink-0 whitespace-nowrap">·&nbsp;{branchRelativeDate}</span>{/if}
													{#if upstreamName}<span class="min-w-0 truncate text-slate-400" title="Tracks {branch.upstream}">·&nbsp;{upstreamName}</span>{/if}
												</div>
											</div>
											{#if !branchSelectionMode || branch.isCurrent}<RowActions actions={localBranchActions(branch)} title={branch.name} />{/if}
										</div>
										{#if isExpanded}
											<div class="ml-5 mt-0.5 mb-1 border-l border-slate-200 dark:border-slate-700 pl-2 space-y-0.5">
												{#if commitState?.isLoading && commitState.commits.length === 0}
													<div class="flex items-center gap-2 py-2 text-xs text-slate-400"><div class="w-3 h-3 border border-slate-400 border-t-transparent rounded-full animate-spin"></div><span>Loading commits...</span></div>
												{:else if !commitState || commitState.commits.length === 0}
													<div class="py-2 text-xs text-slate-400">No commits</div>
												{:else}
											{#each commitState.commits as commit, i (commit.hash)}
												{@const commitExpanded = expandedBranchCommits.has(commit.hash)}
												{@const filesState = branchCommitFileState[commit.hash]}
												{@const commitRelativeDate = formatRelativeTime(commit.date)}
												<div>
														<div
															class="group/commit flex items-center gap-1.5 w-full px-2 py-1.5 rounded-md hover:bg-slate-100 dark:hover:bg-slate-800/60 transition-colors cursor-pointer"
															role="button"
															tabindex="0"
															onclick={() => toggleBranchCommitExpanded(commit.hash)}
															oncontextmenu={(e) => rowContextMenu(e, branchCommitActions(commit, i, branch), commit.message)}
															onkeydown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleBranchCommitExpanded(commit.hash); } }}
														>
															<Icon name={commitExpanded ? 'lucide:chevron-down' : 'lucide:chevron-right'} class="w-3 h-3 shrink-0 text-slate-400" />
															<div class="flex-1 min-w-0 flex flex-col justify-center overflow-hidden">
																<div class="flex min-w-0 items-center gap-2">
																	<span class="flex-1 min-w-0 text-sm text-slate-700 dark:text-slate-300 leading-tight truncate" title={commit.message}>{commit.message}</span>
																</div>
																<div class="flex min-w-0 items-center gap-1.5 mt-0.5">
																	<button type="button" class="font-mono text-xs text-violet-600 dark:text-violet-400 hover:text-violet-800 dark:hover:text-violet-300 bg-transparent border-none cursor-pointer p-0 shrink-0 transition-colors" onclick={(e) => copyCommitHash(commit.hash, e)} title="Copy commit hash">{commit.hashShort}</button>
																	{#if commitRelativeDate}<span class="text-3xs text-slate-400 shrink-0 whitespace-nowrap">{commitRelativeDate}</span>{/if}
																	{#if commit.author}<span class="flex-1 min-w-0 text-xs text-slate-500 truncate">{commit.author}</span>{/if}
																</div>
															</div>
														<RowActions actions={branchCommitActions(commit, i, branch)} title={commit.message} />
															</div>
															{#if commitExpanded}
																<div class="ml-5 mb-1 border-l border-slate-200 dark:border-slate-700 pl-2 space-y-0.5">
																	{#if filesState?.isLoading && filesState.files.length === 0}
																		<div class="flex items-center gap-2 py-1.5 text-xs text-slate-400"><div class="w-3 h-3 border border-slate-400 border-t-transparent rounded-full animate-spin"></div><span>Loading files...</span></div>
																	{:else if !filesState || filesState.files.length === 0}
																		<div class="py-1.5 text-xs text-slate-400">No files</div>
																	{:else}
																		{#each filesState.files as file (`${commit.hash}:${file.oldPath}:${file.newPath}`)}
																			{@const filePath = file.newPath || file.oldPath}
																			{@const fileParts = splitPath(filePath)}
																			<button type="button" class="group/file flex items-center gap-2 w-full px-2 py-1.5 rounded-md text-left hover:bg-slate-100 dark:hover:bg-slate-800/60 transition-colors bg-transparent border-none cursor-pointer" onclick={() => viewCommitFileDiff(file, 0, commit.hash)} title={filePath}><Icon name={getFileIcon(fileParts.fileName) as IconName} class="w-4 h-4 shrink-0" /><PathLabel path={filePath} nameClass="text-slate-600 dark:text-slate-300" /><span class="w-4 text-center text-sm font-bold {getGitStatusColor(file.status)} shrink-0">{getGitStatusLabel(file.status)}</span></button>
																		{/each}
																	{/if}
																</div>
															{/if}
														</div>
													{/each}
													{#if commitState.hasMore}<button type="button" class="flex items-center justify-center gap-2 w-full px-2 py-1.5 text-xs rounded-md text-slate-500 hover:text-violet-500 hover:bg-slate-100 dark:hover:bg-slate-800/60 transition-colors bg-transparent border-none cursor-pointer disabled:opacity-50" onclick={() => loadBranchCommits(branch.name)} disabled={commitState.isLoading}>{#if commitState.isLoading}<div class="w-3 h-3 border border-slate-400 border-t-transparent rounded-full animate-spin"></div>{/if}<span>Load more</span></button>{/if}
												{/if}
											</div>
										{/if}
									</div>
								{/each}
							</div>
						{/if}
					</div>
					{#if branchInfo?.nested && branchInfo.nested.length === 1}
						{@render nestedRepoBlock(branchInfo.nested[0])}
					{/if}
				</div>
			{:else}
				<div
					class="min-h-0 overflow-y-auto px-2"
					class:flex-none={mainBranchesHeight !== undefined}
					class:flex-auto={mainBranchesHeight === undefined}
					style:height={mainBranchesHeight ? `${mainBranchesHeight}px` : undefined}
					style:max-height={mainBranchesHeight ? `${mainBranchesHeight}px` : undefined}
				>
					<div class="pb-2">
						{#if showAddRemoteForm}
							<div class="p-2.5 bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-slate-700 rounded-lg space-y-2">
								<input type="text" bind:value={newRemoteName} placeholder="Remote name (e.g. origin)..." class="field" disabled={addingRemote} />
								<input type="text" bind:value={newRemoteUrl} placeholder="Repository URL..." class="field" onkeydown={(e) => e.key === 'Enter' && handleAddRemote()} disabled={addingRemote} />
								<div class="flex gap-1.5">
									<button type="button" class="flex-1 px-3 py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer border-none {newRemoteName.trim() && newRemoteUrl.trim() && !addingRemote ? 'bg-violet-600 text-white hover:bg-violet-700' : 'bg-slate-200 dark:bg-slate-700 text-slate-400 dark:text-slate-500 cursor-not-allowed'}" onclick={handleAddRemote} disabled={addingRemote || !newRemoteName.trim() || !newRemoteUrl.trim()}>Add Remote</button>
									<button type="button" class="px-3 py-1.5 text-xs font-medium bg-transparent border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-400 rounded-md hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer" onclick={() => { showAddRemoteForm = false; newRemoteName = ''; newRemoteUrl = ''; }}>Cancel</button>
								</div>
							</div>
						{:else}
							<div class="flex gap-1.5">
								<button type="button" class="flex flex-1 items-center justify-center gap-2 py-2 px-3 border border-dashed border-slate-300 dark:border-slate-600 rounded-lg text-xs text-slate-500 hover:text-violet-600 hover:border-violet-400 transition-colors cursor-pointer bg-transparent" onclick={() => (gitHostingStore.publishAccounts.length > 0 ? (showRepoPicker = true) : openHostConnect({ onConnected: () => (showRepoPicker = true) }))} title="Pick one of your repositories on a connected account"><Icon name="lucide:book-marked" class="w-3.5 h-3.5" /><span>From your repositories</span></button>
								<button type="button" class="flex items-center justify-center gap-2 py-2 px-3 border border-dashed border-slate-300 dark:border-slate-600 rounded-lg text-xs text-slate-500 hover:text-violet-600 hover:border-violet-400 transition-colors cursor-pointer bg-transparent" onclick={() => showAddRemoteForm = true} title="Add a remote by URL"><Icon name="lucide:link" class="w-3.5 h-3.5" /><span>By URL</span></button>
							</div>
							{#if remotes.length === 0}
								<button type="button" class="mt-1.5 flex items-center justify-center gap-2 w-full py-2 px-3 rounded-lg text-xs font-semibold text-white bg-violet-600 hover:bg-violet-700 transition-colors cursor-pointer border-none" onclick={() => (gitHostingStore.publishAccounts.length > 0 ? (showPublishModal = true) : openHostConnect({ onConnected: () => (showPublishModal = true) }))}><Icon name="lucide:cloud-upload" class="w-3.5 h-3.5" /><span>Publish repository</span></button>
							{/if}
						{/if}
					</div>
					{#if !branchInfo}
						<div class="flex items-center justify-center py-8"><div class="w-5 h-5 border-2 border-slate-200 dark:border-slate-700 border-t-violet-600 rounded-full animate-spin"></div></div>
					{:else if remotes.length === 0}
						<div class="flex flex-col items-center gap-2 py-8 text-slate-500 dark:text-slate-400 text-xs"><Icon name="lucide:server-off" class="w-6 h-6 opacity-30" /><span>No remote connections</span></div>
					{:else}
						<div class="space-y-0.5">
							{#each remotes as remote (remote.name)}
								{@const remoteBranches = filteredRemoteBranches.filter(b => b.name.startsWith(remote.name + '/'))}
								{@const isActiveRemote = remote.name === selectedRemote}
								{@const remoteRowActions = remoteActions(remote, isActiveRemote, undefined, { onSetActive: () => setActiveRemote(remote.name), onEdit: () => { editingRemote = remote.name; editRemoteName = remote.name; editRemoteUrl = remote.fetchUrl || remote.pushUrl || ''; }, onFetch: () => void handleFetchRemote(remote.name), onRemove: () => void handleRemoveRemote(remote.name) })}
								<div>
									{#if editingRemote === remote.name}
										<div class="p-2.5 bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-slate-700 rounded-lg space-y-2">
											<input type="text" bind:value={editRemoteName} placeholder="Remote name..." class="field" disabled={savingRemote} />
											<input type="text" bind:value={editRemoteUrl} placeholder="Repository URL..." class="field" onkeydown={(e) => e.key === 'Enter' && handleSaveRemote()} disabled={savingRemote} />
											<div class="flex gap-1.5">
												<button type="button" class="flex-1 px-3 py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer border-none {editRemoteName.trim() && editRemoteUrl.trim() && !savingRemote ? 'bg-violet-600 text-white hover:bg-violet-700' : 'bg-slate-200 dark:bg-slate-700 text-slate-400 dark:text-slate-500 cursor-not-allowed'}" onclick={handleSaveRemote} disabled={savingRemote || !editRemoteName.trim() || !editRemoteUrl.trim()}>Save</button>
												<button type="button" class="px-3 py-1.5 text-xs font-medium bg-transparent border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-400 rounded-md hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer" onclick={() => { editingRemote = null; editRemoteName = ''; editRemoteUrl = ''; }}>Cancel</button>
											</div>
										</div>
									{:else}
										<!-- svelte-ignore a11y_no_static_element_interactions -->
										<div class="group flex items-center gap-1.5 pl-1.5 pr-2.5 py-1.5 rounded-md border transition-colors select-none {isActiveRemote ? 'bg-violet-500/10 border-violet-500/20' : 'border-transparent hover:bg-slate-100 dark:hover:bg-slate-800/60'}" oncontextmenu={(e) => rowContextMenu(e, remoteRowActions, remote.name)}>
											<Icon name="lucide:server" class="w-4 h-4 shrink-0 text-slate-400" />
											<div class="flex-1 min-w-0 flex flex-col justify-center overflow-hidden">
												<div class="flex min-w-0 items-center gap-2">
													<span class="min-w-0 text-sm font-medium text-slate-900 dark:text-slate-100 leading-tight truncate">{remote.name}</span>
													{#if isActiveRemote}<span class="shrink-0 text-3xs font-medium px-1.5 py-0.5 rounded bg-violet-500/15 text-violet-600 dark:text-violet-400">Active</span>{/if}
												</div>
												{#if remote.fetchUrl || remote.pushUrl}<span class="text-xs text-slate-500 leading-tight truncate" title={remote.fetchUrl || remote.pushUrl}>{remote.fetchUrl || remote.pushUrl}</span>{/if}
											</div>
											{#if !branchSelectionMode}<RowActions actions={remoteRowActions} title={remote.name} />{/if}
										</div>
									{/if}
									{#if remoteBranches.length > 0}
										<div class="ml-5 mt-0.5 mb-1 border-l border-slate-200 dark:border-slate-700 pl-2 space-y-0.5">
											{#each remoteBranches as branch (branch.name)}
												{@const branchRelativeDate = formatRelativeTime(branch.lastCommitDate)}
												{@const shortName = branch.name.substring(remote.name.length + 1)}
												{@const isSelected = selectedRemoteBranches.some(target => target.remote === remote.name && target.branch === shortName)}
												<div class="group/rb flex items-center gap-1.5 px-2 py-1.5 rounded-md transition-colors select-none {branchSelectionMode ? 'cursor-pointer' : ''} {branchSelectionMode && isSelected ? 'bg-violet-500/10 text-violet-700 dark:text-violet-300' : 'hover:bg-slate-100 dark:hover:bg-slate-800/60'}" role={branchSelectionMode ? 'button' : undefined} tabindex={branchSelectionMode ? 0 : undefined} aria-pressed={branchSelectionMode ? isSelected : undefined} onclick={() => branchSelectionMode && toggleSelectedRemoteBranch(remote.name, shortName)} onkeydown={(e) => { if (branchSelectionMode && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); toggleSelectedRemoteBranch(remote.name, shortName); } }} oncontextmenu={(e) => rowContextMenu(e, remoteBranchActions(branch, remote.name), shortName)}>
													{#if branchSelectionMode}<input type="checkbox" checked={isSelected} onclick={(event) => event.stopPropagation()} onchange={() => toggleSelectedRemoteBranch(remote.name, shortName)} onkeydown={(event) => event.stopPropagation()} aria-label="Select remote branch {shortName} on {remote.name}" />{/if}
													<div class="flex-1 min-w-0 flex flex-col justify-center overflow-hidden">
														<span class="text-sm text-slate-700 dark:text-slate-300 leading-tight truncate" title={branch.name}>{shortName}</span>
														{#if branchRelativeDate}<span class="text-xs text-slate-500 leading-tight">{branchRelativeDate}</span>{/if}
													</div>
													{#if !branchSelectionMode}<RowActions actions={remoteBranchActions(branch, remote.name)} title={shortName} />{/if}
												</div>
											{/each}
										</div>
									{:else if !branchesSearchQuery}
										<p class="ml-5 pl-2 text-xs text-slate-400 dark:text-slate-500 py-1">No branches</p>
									{/if}
								</div>
							{/each}
						</div>
					{/if}
				</div>
				{#if branchInfo?.nested && branchInfo.nested.length === 1}
					{@render nestedRepoBlock(branchInfo.nested[0])}
				{/if}
			{/if}
				{#if branchInfo?.nested && branchInfo.nested.length > 1}
					{#each branchInfo.nested as nested (nested.path)}
						{@render nestedRepoBlock(nested)}
					{/each}
				{/if}
			</div>
		</div>
	{:else if activeView === 'host'}
		<HostingView
			currentBranch={branchInfo?.current ?? null}
			branchPushed={headIsPushed()}
			onCreatePullRequest={openCreatePullRequest}
			onPublish={() => (showPublishModal = true)}
			onItemOpened={() => { if (!isTwoColumnMode) viewMode = 'diff'; }}
		/>
	{:else if activeView === 'more'}
		<!-- More View: Tags / Stash / Contributors -->
		<div class="flex-1 flex flex-col pt-2 min-h-0">
			<div class="flex gap-1 px-2 pb-2 flex-shrink-0">
				<button type="button" class="px-2.5 py-1 text-xs font-medium rounded-md transition-colors cursor-pointer border-none {moreSubTab === 'tags' ? 'bg-violet-500/10 text-violet-600' : 'bg-transparent text-slate-500 hover:text-slate-700 dark:hover:text-slate-300'}" onclick={() => moreSubTab = 'tags'}>Tags{tags.length > 0 ? ` (${tags.length})` : ''}</button>
				<button type="button" class="px-2.5 py-1 text-xs font-medium rounded-md transition-colors cursor-pointer border-none {moreSubTab === 'stash' ? 'bg-violet-500/10 text-violet-600' : 'bg-transparent text-slate-500 hover:text-slate-700 dark:hover:text-slate-300'}" onclick={() => moreSubTab = 'stash'}>Stash{stashEntries.length > 0 ? ` (${stashEntries.length})` : ''}</button>
				<button type="button" class="px-2.5 py-1 text-xs font-medium rounded-md transition-colors cursor-pointer border-none {moreSubTab === 'contributors' ? 'bg-violet-500/10 text-violet-600' : 'bg-transparent text-slate-500 hover:text-slate-700 dark:hover:text-slate-300'}" onclick={() => moreSubTab = 'contributors'}>Contributors{contributors.length > 0 ? ` (${contributors.length})` : ''}</button>
			</div>

			{#if moreSubTab === 'tags'}
			<!-- Tags -->
			<div class="flex-1 flex flex-col min-h-0">
				<div
					class="overflow-y-auto px-2"
					class:flex-none={mainTagsHeight !== undefined}
					class:flex-auto={mainTagsHeight === undefined}
					style:height={mainTagsHeight ? `${mainTagsHeight}px` : undefined}
					style:max-height={mainTagsHeight ? `${mainTagsHeight}px` : undefined}
				>
					<!-- Create tag button/form -->
					<div class="pb-2">
						{#if showCreateTagForm && !tagRepoPath}
							<div class="p-2.5 bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-slate-700 rounded-lg space-y-2">
								<input
									type="text"
									bind:value={newTagName}
									placeholder="Tag name (e.g. v1.0.0)..."
									class="field"
									onkeydown={(e) => e.key === 'Enter' && !newTagMessage && handleCreateTag()}
								/>
								<input
									type="text"
									bind:value={newTagMessage}
									placeholder="Tag message (optional, makes annotated tag)..."
									class="field"
									onkeydown={(e) => e.key === 'Enter' && handleCreateTag()}
								/>
								<div class="flex gap-1.5">
									<button
										type="button"
										class="flex-1 px-3 py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer border-none
											{newTagName.trim()
												? 'bg-violet-600 text-white hover:bg-violet-700'
												: 'bg-slate-200 dark:bg-slate-700 text-slate-400 dark:text-slate-500 cursor-not-allowed'}"
										onclick={handleCreateTag}
										disabled={!newTagName.trim() || ops.isTagging}
									>
										Create Tag
									</button>
									<button
										type="button"
										class="px-3 py-1.5 text-xs font-medium bg-transparent border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-400 rounded-md hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
										onclick={() => { showCreateTagForm = false; newTagName = ''; newTagMessage = ''; tagRepoPath = undefined; }}
									>
										Cancel
									</button>
								</div>
							</div>
						{:else}
							<button
								type="button"
								class="flex items-center justify-center gap-2 w-full py-2 px-3 border border-dashed border-slate-300 dark:border-slate-600 rounded-lg text-xs text-slate-500 hover:text-violet-600 hover:border-violet-400 transition-colors cursor-pointer bg-transparent"
								onclick={() => { tagRepoPath = undefined; showCreateTagForm = true; }}
							>
								<Icon name="lucide:plus" class="w-3.5 h-3.5" />
								<span>Create New Tag</span>
							</button>
						{/if}
					</div>

					{#if isTagsLoading}
						<div class="flex items-center justify-center py-8">
							<div class="w-5 h-5 border-2 border-slate-200 dark:border-slate-700 border-t-violet-600 rounded-full animate-spin"></div>
						</div>
					{:else}
						{@const mainTags = tags.filter(t => !t.repoPath)}
						{#if mainTags.length === 0}
							<div class="flex flex-col items-center justify-center gap-2 py-8 text-slate-500 text-xs">
								<Icon name="lucide:tag" class="w-6 h-6 opacity-30" />
								<span>No tags</span>
							</div>
						{:else}
							<div class="space-y-1 pb-2">
								{#each mainTags as tag (tag.name)}
									{@const tagRelativeDate = formatRelativeTime(tag.date)}
									<!-- svelte-ignore a11y_no_static_element_interactions -->
									<div class="group flex items-center gap-2 px-2.5 py-2 rounded-md hover:bg-slate-100 dark:hover:bg-slate-800/60 transition-colors" oncontextmenu={(e) => rowContextMenu(e, tagActions(tag), tag.name)}>
										<div class="flex-1 min-w-0">
											<p class="text-sm font-medium text-slate-900 dark:text-slate-100 truncate">{tag.name}</p>
											<div class="flex min-w-0 items-center gap-1.5">
												<button
													type="button"
													class="text-xs font-mono text-slate-400 dark:text-slate-500 hover:text-violet-600 dark:hover:text-violet-400 bg-transparent border-none cursor-pointer p-0 shrink-0 transition-colors"
													onclick={(e) => copyTagHash(tag.hash, e)}
													title="Copy tag hash"
												>{tag.hash.slice(0, 7)}</button>
												{#if tagRelativeDate}<span class="text-xs text-slate-400 dark:text-slate-500 shrink-0 whitespace-nowrap">{tagRelativeDate}</span>{/if}
												{#if tag.message}
													<span class="flex-1 min-w-0 text-xs text-slate-400 dark:text-slate-500 truncate">{tag.message}</span>
												{/if}
											</div>
										</div>
										<RowActions actions={tagActions(tag)} title={tag.name} />
									</div>
								{/each}
							</div>
						{/if}
					{/if}
				</div>
				{#if branchInfo?.nested && branchInfo.nested.length > 0}
					{#each branchInfo.nested as nested (nested.path)}
						{@render nestedTagBlock(nested)}
					{/each}
				{/if}
			</div>
			{:else if moreSubTab === 'stash'}
			<!-- Stash -->
			<div class="flex-1 flex flex-col min-h-0">
				<div
					class="overflow-y-auto px-2"
					class:flex-none={mainStashHeight !== undefined}
					class:flex-auto={mainStashHeight === undefined}
					style:height={mainStashHeight ? `${mainStashHeight}px` : undefined}
					style:max-height={mainStashHeight ? `${mainStashHeight}px` : undefined}
				>
					<div class="pb-2">
						{#if showStashSaveForm && !stashRepoPath}
							<div class="p-2.5 bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-slate-700 rounded-lg space-y-2">
								<input type="text" data-stash-message-input bind:value={stashMessage} placeholder="Stash message (optional)..." class="field" onkeydown={(e) => e.key === 'Enter' && handleStashSave()} />
								<!-- Scope: stash everything vs. only the staged (index) changes -->
								<div class="flex gap-1 p-0.5 bg-slate-100 dark:bg-slate-800 rounded-md">
									<button type="button" class="flex-1 px-2 py-1 text-xs font-medium rounded transition-colors cursor-pointer border-none {stashScope === 'all' ? 'bg-white dark:bg-slate-700 text-slate-900 dark:text-slate-100 shadow-sm' : 'bg-transparent text-slate-500 hover:text-slate-700 dark:hover:text-slate-300'}" onclick={() => stashScope = 'all'} title="Staged and unstaged changes to tracked files">Tracked</button>
									<button type="button" class="flex-1 px-2 py-1 text-xs font-medium rounded transition-colors cursor-pointer border-none {stashScope === 'untracked' ? 'bg-white dark:bg-slate-700 text-slate-900 dark:text-slate-100 shadow-sm' : 'bg-transparent text-slate-500 hover:text-slate-700 dark:hover:text-slate-300'}" onclick={() => stashScope = 'untracked'} title="Tracked changes plus untracked files (--include-untracked)">+ Untracked</button>
<button type="button" class="flex-1 px-2 py-1 text-xs font-medium rounded transition-colors cursor-pointer border-none {stashScope === 'staged' ? 'bg-white dark:bg-slate-700 text-slate-900 dark:text-slate-100 shadow-sm' : 'bg-transparent text-slate-500 hover:text-slate-700 dark:hover:text-slate-300'}" onclick={() => stashScope = 'staged'} title="Only what is staged (--staged)">Staged only</button>
								</div>
								<div class="flex gap-1.5"><button type="button" class="flex-1 px-3 py-1.5 text-xs font-medium rounded-md bg-violet-600 text-white hover:bg-violet-700 transition-colors cursor-pointer border-none disabled:opacity-40 disabled:cursor-not-allowed" onclick={handleStashSave} disabled={!!busyReason('isStashing')}>Stash Changes</button><button type="button" class="px-3 py-1.5 text-xs font-medium bg-transparent border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-400 rounded-md hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer" onclick={() => { showStashSaveForm = false; stashMessage = ''; stashScope = 'all'; stashRepoPath = undefined; }}>Cancel</button></div>
							</div>
						{:else}
							<button type="button" class="flex items-center justify-center gap-2 w-full py-2 px-3 border border-dashed border-slate-300 dark:border-slate-600 rounded-lg text-xs text-slate-500 hover:text-violet-600 hover:border-violet-400 transition-colors cursor-pointer bg-transparent" onclick={() => { stashScope = 'all'; stashRepoPath = undefined; showStashSaveForm = true; }}><Icon name="lucide:plus" class="w-3.5 h-3.5" /><span>Stash Current Changes</span></button>
						{/if}
					</div>
					{#if isStashLoading}
						<div class="flex items-center justify-center py-8"><div class="w-5 h-5 border-2 border-slate-200 dark:border-slate-700 border-t-violet-600 rounded-full animate-spin"></div></div>
					{:else}
						{@const mainStashEntries = stashEntries.filter(e => !e.repoPath)}
						{#if mainStashEntries.length === 0}
							<div class="flex flex-col items-center justify-center gap-2 py-8 text-slate-500 text-xs"><Icon name="lucide:archive" class="w-6 h-6 opacity-30" /><span>No stashed changes</span></div>
						{:else}
							<div class="space-y-0.5 pb-2">
								{#each mainStashEntries as entry (getStashKey(entry))}
									{@const relativeDate = formatRelativeTime(entry.date)}
									{@const key = getStashKey(entry)}
									{@const stashExpanded = expandedStashes.has(key)}
									{@const sFiles = stashFileState[key]}
									<div>
										<div
											class="group flex items-center gap-1.5 pl-1.5 pr-2.5 py-1.5 rounded-md hover:bg-slate-100 dark:hover:bg-slate-800/60 transition-colors cursor-pointer"
											role="button"
											tabindex="0"
											onclick={() => toggleStashExpanded(entry)}
											oncontextmenu={(e) => rowContextMenu(e, stashActions(entry), entry.message)}
											onkeydown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleStashExpanded(entry); } }}
										>
											<Icon name={stashExpanded ? 'lucide:chevron-down' : 'lucide:chevron-right'} class="w-3.5 h-3.5 shrink-0 text-slate-400" />
											<div class="flex-1 min-w-0 flex flex-col justify-center overflow-hidden">
												<p class="text-sm font-medium text-slate-900 dark:text-slate-100 truncate">{entry.message}</p>
												<p class="text-xs text-slate-400 dark:text-slate-500">
													<span>stash@&#123;{entry.index}&#125;</span>
													{#if relativeDate}
														<span class="mx-1">·</span><span>{relativeDate}</span>
													{/if}
												</p>
											</div>
											<RowActions actions={stashActions(entry)} title={entry.message} />
										</div>
										{#if stashExpanded}
											<div class="ml-5 mt-0.5 mb-1 border-l border-slate-200 dark:border-slate-700 pl-2 space-y-0.5">
												{#if sFiles?.isLoading && sFiles.files.length === 0}
													<div class="flex items-center gap-2 py-1.5 text-xs text-slate-400"><div class="w-3 h-3 border border-slate-400 border-t-transparent rounded-full animate-spin"></div><span>Loading files...</span></div>
												{:else if !sFiles || sFiles.files.length === 0}
													<div class="py-1.5 text-xs text-slate-400">No files</div>
												{:else}
													{#each sFiles.files as file (`${key}:${file.oldPath}:${file.newPath}`)}
														{@const filePath = file.newPath || file.oldPath}
														{@const fileParts = splitPath(filePath)}
														<button type="button" class="flex items-center gap-2 w-full px-2 py-1.5 rounded-md text-left hover:bg-slate-100 dark:hover:bg-slate-800/60 transition-colors bg-transparent border-none cursor-pointer" onclick={() => viewStashFileDiff(file, entry)} title={filePath}><Icon name={getFileIcon(fileParts.fileName) as IconName} class="w-4 h-4 shrink-0" /><PathLabel path={filePath} nameClass="text-slate-600 dark:text-slate-300" /><span class="w-4 text-center text-sm font-bold {getGitStatusColor(file.status)} shrink-0">{getGitStatusLabel(file.status)}</span></button>
													{/each}
												{/if}
											</div>
										{/if}
									</div>
								{/each}
							</div>
						{/if}
					{/if}
				</div>
				{#if branchInfo?.nested && branchInfo.nested.length > 0}
					{#each branchInfo.nested as nested (nested.path)}
						{@render nestedStashBlock(nested)}
					{/each}
				{/if}
			</div>
			{:else}
			<!-- Contributors -->
			<div class="flex-1 flex flex-col min-h-0">
				<div
					class="overflow-y-auto px-2"
					class:flex-none={mainContributorsHeight !== undefined}
					class:flex-auto={mainContributorsHeight === undefined}
					style:height={mainContributorsHeight ? `${mainContributorsHeight}px` : undefined}
					style:max-height={mainContributorsHeight ? `${mainContributorsHeight}px` : undefined}
				>
					{#if isContributorsLoading}
						<div class="flex items-center justify-center py-8"><div class="w-5 h-5 border-2 border-slate-200 dark:border-slate-700 border-t-violet-600 rounded-full animate-spin"></div></div>
					{:else if contributors.length === 0}
						<div class="flex flex-col items-center justify-center gap-2 py-8 text-slate-500 text-xs"><Icon name="lucide:users" class="w-6 h-6 opacity-30" /><span>No contributors</span></div>
					{:else}
						<div class="space-y-0.5 pb-2">
							{#each contributors as c, ci (`${c.key}:${ci}`)}
								{@const expanded = expandedContributors.has(c.key)}
								{@const share = contributorTotal > 0 ? Math.round((c.count / contributorTotal) * 100) : 0}
								{@const lastActive = formatRelativeTime(c.lastDate)}
								<div>
									<div
										class="flex items-center gap-2 px-2.5 py-2 rounded-md hover:bg-slate-100 dark:hover:bg-slate-800/60 transition-colors cursor-pointer"
										role="button"
										tabindex="0"
										onclick={() => toggleContributor(c.key)}
										onkeydown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleContributor(c.key); } }}
									>
										<Icon name={expanded ? 'lucide:chevron-down' : 'lucide:chevron-right'} class="w-3 h-3 shrink-0 text-slate-400" />
										<div class="flex-1 min-w-0">
											<div class="flex items-center gap-2 min-w-0">
												<p class="flex-1 text-sm text-slate-700 dark:text-slate-300 truncate">{c.name}</p>
												<span class="text-3xs text-slate-400 shrink-0 tabular-nums">{c.count} commit{c.count === 1 ? '' : 's'}{lastActive ? ` · ${lastActive}` : ''}</span>
											</div>
											<p class="text-xs text-slate-400 dark:text-slate-500 truncate">{c.email}</p>
											<div class="flex items-center gap-2">
												<div class="flex-1 h-1 rounded-full bg-slate-200/70 dark:bg-slate-700/60 overflow-hidden">
													<div class="h-full rounded-full bg-violet-500/70" style="width: {share}%"></div>
												</div>
												<span class="text-3xs text-slate-400 shrink-0 tabular-nums">{share}%</span>
											</div>
										</div>
									</div>
									{#if expanded}
										{@const list = contributorCommits(c.key)}
										{@const listLoading = contributorCommitsCache[c.key] === null}
										{@const visible = contributorVisible[c.key] ?? CONTRIBUTOR_COMMIT_PAGE_SIZE}
										<div class="ml-5 mb-1 border-l border-slate-200 dark:border-slate-700 pl-2 space-y-0.5">
											{#if listLoading}
												<div class="flex items-center gap-2 py-1.5 text-xs text-slate-400"><div class="w-3 h-3 border border-slate-400 border-t-transparent rounded-full animate-spin"></div><span>Loading commits...</span></div>
											{:else if list.length === 0}
												<div class="py-1.5 text-xs text-slate-400">No commits in the sampled history</div>
											{:else}
												{#each list.slice(0, visible) as commit (commit.hash)}
													{@const commitExpanded = expandedBranchCommits.has(commit.hash)}
													{@const filesState = branchCommitFileState[commit.hash]}
													{@const rel = formatRelativeTime(commit.date)}
													<div>
														<div
															class="flex items-center gap-1.5 w-full px-2 py-1.5 rounded-md hover:bg-slate-100 dark:hover:bg-slate-800/60 transition-colors cursor-pointer"
															role="button"
															tabindex="0"
															onclick={() => toggleBranchCommitExpanded(commit.hash)}
															onkeydown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleBranchCommitExpanded(commit.hash); } }}
														>
															<Icon name={commitExpanded ? 'lucide:chevron-down' : 'lucide:chevron-right'} class="w-3 h-3 shrink-0 text-slate-400" />
															<div class="flex-1 min-w-0 flex flex-col justify-center overflow-hidden">
																<div class="flex min-w-0 items-center gap-2">
																	<span class="flex-1 min-w-0 text-sm text-slate-700 dark:text-slate-300 leading-tight truncate" title={commit.message}>{commit.message}</span>
																</div>
																<div class="flex min-w-0 items-center gap-1.5 mt-0.5">
																	<button type="button" class="font-mono text-xs text-violet-600 dark:text-violet-400 hover:text-violet-800 dark:hover:text-violet-300 bg-transparent border-none cursor-pointer p-0 shrink-0 transition-colors" onclick={(e) => copyCommitHash(commit.hash, e)} title="Copy commit hash">{commit.hashShort}</button>
																	{#if rel}<span class="text-3xs text-slate-400 shrink-0 whitespace-nowrap">{rel}</span>{/if}
																</div>
															</div>
														</div>
														{#if commitExpanded}
															<div class="ml-5 mb-1 border-l border-slate-200 dark:border-slate-700 pl-2 space-y-0.5">
																{#if filesState?.isLoading && filesState.files.length === 0}
																	<div class="flex items-center gap-2 py-1.5 text-xs text-slate-400"><div class="w-3 h-3 border border-slate-400 border-t-transparent rounded-full animate-spin"></div><span>Loading files...</span></div>
																{:else if !filesState || filesState.files.length === 0}
																	<div class="py-1.5 text-xs text-slate-400">No files</div>
																{:else}
																	{#each filesState.files as file (`${commit.hash}:${file.oldPath}:${file.newPath}`)}
																		{@const filePath = file.newPath || file.oldPath}
																		{@const fileParts = splitPath(filePath)}
																		<button type="button" class="group/file flex items-center gap-2 w-full px-2 py-1.5 rounded-md text-left hover:bg-slate-100 dark:hover:bg-slate-800/60 transition-colors bg-transparent border-none cursor-pointer" onclick={() => viewCommitFileDiff(file, 0, commit.hash)} title={filePath}><Icon name={getFileIcon(fileParts.fileName) as IconName} class="w-4 h-4 shrink-0" /><PathLabel path={filePath} nameClass="text-slate-600 dark:text-slate-300" /><span class="w-4 text-center text-sm font-bold {getGitStatusColor(file.status)} shrink-0">{getGitStatusLabel(file.status)}</span></button>
																	{/each}
																{/if}
															</div>
														{/if}
													</div>
												{/each}
												{#if visible < list.length}
													<button type="button" class="flex items-center justify-center gap-2 w-full px-2 py-1.5 text-xs rounded-md text-slate-500 hover:text-violet-500 hover:bg-slate-100 dark:hover:bg-slate-800/60 transition-colors bg-transparent border-none cursor-pointer" onclick={() => loadMoreContributorCommits(c.key)}><span>Load more ({list.length - visible})</span></button>
												{/if}
											{/if}
										</div>
									{/if}
								</div>
							{/each}
						</div>
					{/if}
				</div>
				{#if branchInfo?.nested && branchInfo.nested.length > 0}
					{#each branchInfo.nested as nested (nested.path)}
						{@render nestedContributorBlock(nested)}
					{/each}
				{/if}
			</div>
			{/if}
		</div>
	{/if}
{/snippet}

<!-- Diff panel snippet -->
{#snippet diffPanel()}
	{#if activeView === 'host'}
		<HostingDetail onBack={isTwoColumnMode || viewport.isCompact ? undefined : () => (viewMode = 'list')} />
	{:else}
	{@render tabBar()}
	<div class="flex-1 overflow-hidden">
		{#if activeTab}
			<DiffViewer
				diff={activeTab.diff}
				isLoading={activeTab.isLoading}
				inlinePreview={activeTab.section === 'conflicted'}
				section={activeTab.section}
				titleShown={viewport.isCompact && !isTwoColumnMode}
				scrollTop={activeTab.scrollTop ?? 0}
				onScroll={handleDiffScroll}
			/>
		{:else}
			<div class="h-full flex flex-col items-center justify-center gap-2 text-slate-500 text-xs">
				<Icon name="lucide:file-diff" class="w-8 h-8 opacity-30" />
				<span>Select a file to view diff</span>
			</div>
		{/if}
	</div>
	{/if}
{/snippet}

<div class="h-full flex flex-col bg-transparent" bind:this={containerRef}>
	{#if !hasActiveProject}
		<div class="flex-1 flex flex-col items-center justify-center gap-3 text-slate-600 dark:text-slate-500 text-sm">
			<Icon name="lucide:git-branch" class="w-10 h-10 opacity-30" />
			<span>No project selected</span>
		</div>
	{:else if !statusLoaded}
		<div class="flex-1 flex flex-col items-center justify-center gap-3 text-slate-600 dark:text-slate-500 text-sm">
			<div class="w-6 h-6 border-2 border-slate-200 dark:border-slate-800 border-t-violet-600 rounded-full animate-spin"></div>
			<span>Loading...</span>
		</div>
	{:else if !isRepo}
		<div class="flex-1 flex flex-col items-center justify-center gap-4 text-slate-600 dark:text-slate-500 text-sm px-6">
			<Icon name="lucide:git-branch" class="w-10 h-10 opacity-30" />
			<span>Not a git repository</span>
			<p class="text-xs text-slate-400 dark:text-slate-500 text-center max-w-60">
				Initialize a git repository to start tracking your changes.
			</p>
			<button
				type="button"
				class="flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-medium transition-all duration-150
					{isInitializing
						? 'bg-slate-100 dark:bg-slate-800 text-slate-400 cursor-not-allowed'
						: 'bg-violet-600 text-white hover:bg-violet-700 cursor-pointer'}"
				onclick={handleInit}
				disabled={isInitializing}
			>
				{#if isInitializing}
					<div class="w-4 h-4 border-2 border-slate-400/40 border-t-slate-600 dark:border-slate-500/40 dark:border-t-slate-200 rounded-full animate-spin"></div>
					<span>Initializing...</span>
				{:else}
					<Icon name="lucide:folder-git-2" class="w-4 h-4" />
					<span>Initialize Repository</span>
				{/if}
			</button>
		</div>
	{:else}
		<div class="flex-1 overflow-hidden">
			<!-- Unified layout: always render both panels to preserve state (like Files panel) -->
			<div class="h-full flex" class:select-none={isResizing} class:cursor-col-resize={isResizing}>
				<!-- Left panel: Changes list -->
				<div
					class={isTwoColumnMode
						? 'flex-shrink-0 h-full overflow-hidden flex flex-col'
						: (viewMode === 'list' ? 'w-full h-full overflow-hidden flex flex-col' : 'hidden')}
					style={isTwoColumnMode ? `width: ${leftPanelWidth}px` : undefined}
				>
					{@render viewTabBar()}
					<!-- @container: row actions collapse behind ⋯ by this width, not by hover. -->
					<div class="@container flex-1 flex flex-col min-h-0 overflow-hidden">
						{@render changesList()}
					</div>
				</div>


				{#if isTwoColumnMode}
				<!-- Column resize handle -->
				<div
					class="relative flex-shrink-0 h-full w-px cursor-col-resize group"
					role="separator"
					aria-orientation="vertical"
					onmousedown={startColumnResize}
				>
					<!-- Invisible extended hit area (6px each side) -->
					<div class="absolute inset-y-0 -left-1.5 -right-1.5 cursor-col-resize z-10"></div>
					<!-- Visual line: 1px default, expands to 4px on hover -->
					<div class="absolute inset-y-0 left-1/2 -translate-x-1/2 w-px group-hover:w-1 bg-slate-200 dark:bg-slate-700 group-hover:bg-blue-400 dark:group-hover:bg-blue-500 transition-all duration-150"></div>
				</div>
			{/if}

			<!-- Right panel: Diff viewer -->
				<div
					class={isTwoColumnMode
						? 'flex-1 h-full overflow-hidden flex flex-col'
						: (viewMode === 'diff' ? 'w-full h-full flex flex-col' : 'hidden')}
				>
					{@render diffPanel()}
				</div>
			</div>
		</div>
	{/if}


	<PublishRepoModal
		isOpen={showPublishModal}
		{projectId}
		defaultName={projectState.currentProject?.name ?? ''}
		existingRemotes={remotes.map((remote) => remote.name)}
		onClose={() => (showPublishModal = false)}
		onPublished={() => void handlePublished()}
	/>
	<RepoPickerModal
		isOpen={showRepoPicker}
		{projectId}
		existingRemotes={remotes.map((remote) => remote.name)}
		onClose={() => (showRepoPicker = false)}
		onAdd={addRemoteFromPicker}
	/>
	<ForkOfferDialog
		offer={forkOffer}
		{projectId}
		onClose={() => (forkOffer = null)}
		onForked={() => void handlePublished()}
	/>
	<PullRequestComposer
		bind:isOpen={prComposerOpen}
		onClose={() => (prComposerOpen = false)}
		onOpenItem={openHostItem}
	/>

	<!-- Merge Branch Modal -->
	<Modal
		isOpen={showMergeBranchModal}
		onClose={closeMergeBranchModal}
		size="md"
	>
		{#snippet header()}
			<div class="flex items-center justify-between px-4 py-3 md:px-6 md:py-4">
				<div class="flex items-center gap-2.5">
					<Icon
						name={mergeIntent === 'rebase' ? 'lucide:git-pull-request-arrow' : 'lucide:git-merge'}
						class="w-5 h-5 text-violet-600"
					/>
					<div>
						<h2 class="text-base md:text-lg font-bold text-slate-900 dark:text-slate-100">
							{mergeIntent === 'rebase' ? 'Rebase Branch' : 'Merge Branch'}
						</h2>
						<p class="text-xs text-slate-500 dark:text-slate-400">
							{mergeIntent === 'rebase' ? 'Replay' : 'Merge into'}
							<span class="font-mono text-slate-700 dark:text-slate-300">{mergeTargetBranch}</span>
							{mergeIntent === 'rebase' ? 'onto the branch below' : ''}
						</p>
					</div>
				</div>
				<button
					type="button"
					class="p-1.5 md:p-2 rounded-lg text-slate-500 hover:text-slate-900 dark:hover:text-slate-100 hover:bg-violet-500/10 transition-colors"
					onclick={closeMergeBranchModal}
					title="Close merge branch modal"
					aria-label="Close merge branch modal"
				>
					<Icon name="lucide:x" class="w-4 h-4 md:w-5 md:h-5" />
				</button>
			</div>
		{/snippet}

		{#snippet children()}
			<div class="space-y-4">
					<div>
						<label class="block text-sm font-semibold text-slate-700 dark:text-slate-300 mb-2" for="merge-branch-select">
							Source Branch
						</label>
						<p class="mb-2 text-xs text-slate-500 dark:text-slate-400">
							Local branches only. The current branch is selected automatically as the merge target.
						</p>
						<select
						id="merge-branch-select"
						bind:value={mergeBranchName}
						class="field"
						disabled={mergeableBranches.length === 0 || isMoreBusy}
					>
						{#each mergeableBranches as branch (branch.name)}
							<option value={branch.name}>{branch.name}</option>
						{/each}
					</select>
					{#if selectedMergeBranch}
						<p class="mt-1.5 text-xs text-slate-500 dark:text-slate-400">
							{selectedMergeBranch.ahead} ahead, {selectedMergeBranch.behind} behind relative to upstream.
						</p>
					{/if}
				</div>

				{#if mergeIntent === 'rebase'}
					<div class="rounded-lg border border-amber-500/40 bg-amber-500/10 p-3">
						<p class="text-xs text-amber-800 dark:text-amber-200">
							Runs <code class="font-mono">git rebase --autostash {mergeBranchName || '<branch>'}</code>.
							This rewrites your commits on top of that branch, so don't rebase a branch
							you have already shared unless you intend to force-push. Local changes are
							stashed and restored automatically.
						</p>
					</div>
				{:else}
				<div>
					<div class="text-sm font-semibold text-slate-700 dark:text-slate-300 mb-2">Merge Mode</div>
					<div class="grid grid-cols-1 gap-2">
						<button
							type="button"
							class="flex items-start gap-3 p-3 rounded-lg border text-left transition-colors
								{mergeMode === 'default'
									? 'border-violet-500 bg-violet-500/10'
									: 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:border-violet-400'}"
							onclick={() => mergeMode = 'default'}
							disabled={isMoreBusy}
						>
							<span class="mt-0.5 flex-none flex h-4 w-4 items-center justify-center rounded-full border {mergeMode === 'default' ? 'border-violet-600 bg-violet-600' : 'border-slate-300 dark:border-slate-600'}">
								{#if mergeMode === 'default'}
									<span class="flex-none h-1.5 w-1.5 rounded-full bg-white"></span>
								{/if}
							</span>
							<span class="min-w-0">
								<span class="block text-sm font-semibold text-slate-900 dark:text-slate-100">Default</span>
								<span class="block text-xs text-slate-500 dark:text-slate-400">
									Runs <code class="font-mono">git merge {mergeBranchName || '<branch>'}</code>. Git may fast-forward when possible, otherwise it creates a merge commit.
								</span>
							</span>
						</button>

						<button
							type="button"
							class="flex items-start gap-3 p-3 rounded-lg border text-left transition-colors
								{mergeMode === 'no-ff'
									? 'border-violet-500 bg-violet-500/10'
									: 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:border-violet-400'}"
							onclick={() => mergeMode = 'no-ff'}
							disabled={isMoreBusy}
						>
							<span class="mt-0.5 flex-none flex h-4 w-4 items-center justify-center rounded-full border {mergeMode === 'no-ff' ? 'border-violet-600 bg-violet-600' : 'border-slate-300 dark:border-slate-600'}">
								{#if mergeMode === 'no-ff'}
									<span class="flex-none h-1.5 w-1.5 rounded-full bg-white"></span>
								{/if}
							</span>
							<span class="min-w-0">
								<span class="block text-sm font-semibold text-slate-900 dark:text-slate-100">--no-ff</span>
								<span class="block text-xs text-slate-500 dark:text-slate-400">
									Runs <code class="font-mono">git merge --no-ff {mergeBranchName || '<branch>'}</code>. Always creates a merge commit to preserve branch history.
								</span>
							</span>
						</button>

						<button
							type="button"
							class="flex items-start gap-3 p-3 rounded-lg border text-left transition-colors
								{mergeMode === 'squash'
									? 'border-violet-500 bg-violet-500/10'
									: 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:border-violet-400'}"
							onclick={() => mergeMode = 'squash'}
							disabled={isMoreBusy}
						>
							<span class="mt-0.5 flex-none flex h-4 w-4 items-center justify-center rounded-full border {mergeMode === 'squash' ? 'border-violet-600 bg-violet-600' : 'border-slate-300 dark:border-slate-600'}">
								{#if mergeMode === 'squash'}
									<span class="flex-none h-1.5 w-1.5 rounded-full bg-white"></span>
								{/if}
							</span>
							<span class="min-w-0">
								<span class="block text-sm font-semibold text-slate-900 dark:text-slate-100">--squash</span>
								<span class="block text-xs text-slate-500 dark:text-slate-400">
									Runs <code class="font-mono">git merge --squash {mergeBranchName || '<branch>'}</code>. Collapses the branch into staged changes — you still write the commit yourself.
								</span>
							</span>
						</button>
					</div>
				</div>
				{/if}
			</div>
		{/snippet}

		{#snippet footer()}
			<button
				type="button"
				class="px-3 py-2 text-sm font-medium bg-transparent border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-400 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
				onclick={closeMergeBranchModal}
				disabled={isMoreBusy}
			>
				Cancel
			</button>
			<button
				type="button"
				class="flex items-center gap-2 px-3 py-2 text-sm font-semibold rounded-lg transition-colors
					{mergeBranchName && !isMoreBusy
						? 'bg-violet-600 text-white hover:bg-violet-700 cursor-pointer'
						: 'bg-slate-200 dark:bg-slate-700 text-slate-400 dark:text-slate-500 cursor-not-allowed'}"
				onclick={() =>
					mergeIntent === 'rebase'
						? void runRebaseOnto(mergeBranchName)
						: void runMergeBranch(mergeBranchName, mergeMode)}
				disabled={!mergeBranchName || isMoreBusy}
			>
				{#if isMoreBusy}
					<div class="w-3.5 h-3.5 border-2 border-slate-400/40 border-t-slate-600 dark:border-slate-500/40 dark:border-t-slate-200 rounded-full animate-spin"></div>
				{:else}
					<Icon
						name={mergeIntent === 'rebase' ? 'lucide:git-pull-request-arrow' : 'lucide:git-merge'}
						class="w-3.5 h-3.5"
					/>
				{/if}
				{mergeIntent === 'rebase' ? 'Rebase Branch' : 'Merge Branch'}
			</button>
		{/snippet}
	</Modal>


	<!-- Conflict Resolver Modal -->
	<ConflictResolver
		isOpen={showConflictResolver}
		{conflictFiles}
		isLoading={isConflictLoading}
		initialPath={conflictInitialPath}
		onResolve={resolveConflict}
		operation={resolverOperation}
		onResolveWithAI={resolveWithAI}
		onResolveAllWithAI={resolveAllWithAI}
		onAbortMerge={abortMerge}
		busy={ops.isResolving}
		onClose={() => {
			showConflictResolver = false;
			conflictInitialPath = null;
		}}
	/>

	<Dialog
		bind:isOpen={branchDeleteModalOpen}
		onClose={closeBranchDeleteModal}
		title={branchDeleteItems.length === 1 ? 'Delete Branch' : 'Delete Branches'}
		type="error"
		message={branchDeleteItems.length === 1
			? `Delete branch "${branchDeleteItems[0]?.name ?? ''}"?`
			: 'Delete selected local branches?'}
		confirmText="Delete"
		onConfirm={confirmBranchDeleteModal}
	>
		{#snippet extraContent()}
			{@const upstreamItems = branchDeleteItems.filter(item => item.upstream)}
			{#if upstreamItems.length > 0}
				<div class="mt-4 overflow-hidden rounded-lg border border-violet-500/20 bg-violet-500/5">
					<div class="flex items-center gap-2 px-3 pb-2 pt-3 text-violet-700 dark:text-violet-300">
						<Icon name="lucide:git-branch" class="h-4 w-4 shrink-0 text-violet-500" />
						<span class="text-xs font-semibold">Also delete remote branches</span>
					</div>
					<div class="max-h-64 divide-y divide-violet-500/15 overflow-y-auto">
						{#each upstreamItems as item, index (item.name)}
							<div class="px-3 py-2.5">
								<label class="flex cursor-pointer items-center gap-2">
									<input type="checkbox" bind:checked={item.deleteUpstream} aria-label="Delete {item.upstream}" />
									<span class="block break-all font-mono text-xs text-violet-700 dark:text-violet-300">{item.upstream}</span>
								</label>
							</div>
						{/each}
					</div>
				</div>
			{/if}
		{/snippet}
	</Dialog>

	<!-- Upstream Modal -->
	<Modal isOpen={showUpstreamModal} onClose={() => (showUpstreamModal = false)} size="sm">
		{#snippet header()}
			<div class="flex items-center justify-between px-4 py-3 md:px-6 md:py-4">
				<div class="flex items-center gap-2.5">
					<Icon name="lucide:git-branch" class="w-5 h-5 text-violet-600" />
					<div>
						<h2 class="text-base font-bold text-slate-900 md:text-lg dark:text-slate-100">
							Branch Upstream
						</h2>
						<p class="text-xs text-slate-500 dark:text-slate-400">
							Where <span class="font-mono text-slate-700 dark:text-slate-300">{branchInfo?.current ?? ''}</span>
							pushes and pulls
						</p>
					</div>
				</div>
				<button
					type="button"
					class="rounded-lg p-1.5 text-slate-500 transition-colors hover:bg-violet-500/10 hover:text-slate-900 md:p-2 dark:hover:text-slate-100"
					onclick={() => (showUpstreamModal = false)}
					title="Close upstream modal"
					aria-label="Close upstream modal"
				>
					<Icon name="lucide:x" class="w-4 h-4 md:w-5 md:h-5" />
				</button>
			</div>
		{/snippet}

		{#snippet children()}
			<div class="flex flex-col gap-3">
				<div>
					<label
						for="upstream-remote"
						class="mb-1 block text-sm font-semibold text-slate-700 dark:text-slate-300"
					>
						Remote
					</label>
					<select
						id="upstream-remote"
						bind:value={upstreamRemote}
						class="field"
					>
						{#each remotes as remote (remote.name)}
							<option value={remote.name}>{remote.name}</option>
						{/each}
					</select>
				</div>
				<div>
					<label
						for="upstream-branch"
						class="mb-1 block text-sm font-semibold text-slate-700 dark:text-slate-300"
					>
						Remote branch
					</label>
					<input
						id="upstream-branch"
						type="text"
						bind:value={upstreamBranch}
						placeholder={branchInfo?.current ?? 'branch'}
						class="field"
					/>
					<p class="mt-1 text-xs text-slate-500 dark:text-slate-400">
						The remote-tracking ref must already exist — fetch first if it does not.
					</p>
				</div>
				{#if pushTarget?.isUrl}
					<p class="rounded-lg bg-amber-500/10 px-2.5 py-2 text-xs text-amber-800 dark:text-amber-200">
						This branch currently tracks a URL
						(<span class="font-mono">{shortRemoteLabel(pushTarget.remote)}</span>), which is normal
						for a pull request checked out from a fork. Changing it here will redirect future
						pushes to a named remote instead.
					</p>
				{/if}
			</div>
		{/snippet}

		{#snippet footer()}
			<button
				type="button"
				class="rounded-lg border-none bg-transparent px-3 py-2 text-sm font-medium text-red-600 transition-colors hover:bg-red-500/10 disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:bg-transparent dark:text-red-400
					{ops.isConfiguring ? '' : 'cursor-pointer'}"
				onclick={clearUpstream}
				disabled={!!busyReason('isConfiguring')}
			>
				Clear upstream
			</button>
			<button
				type="button"
				class="cursor-pointer rounded-lg border border-slate-200 bg-transparent px-3 py-2 text-sm font-medium text-slate-600 transition-colors hover:bg-slate-100 dark:border-slate-700 dark:text-slate-400 dark:hover:bg-slate-800"
				onclick={() => (showUpstreamModal = false)}
			>
				Cancel
			</button>
			<button
				type="button"
				class="flex items-center gap-2 rounded-lg px-3 py-2 text-sm font-semibold transition-colors
					{upstreamRemote.trim() && !ops.isConfiguring
					? 'cursor-pointer bg-violet-600 text-white hover:bg-violet-700'
					: 'cursor-not-allowed bg-slate-200 text-slate-400 dark:bg-slate-700 dark:text-slate-500'}"
				onclick={() => void saveUpstream()}
				disabled={!upstreamRemote.trim() || ops.isConfiguring}
			>
				{#if ops.isConfiguring}
					<div class="h-3.5 w-3.5 animate-spin rounded-full border-2 border-slate-400/40 border-t-slate-600 dark:border-slate-500/40 dark:border-t-slate-200"></div>
				{/if}
				Set Upstream
			</button>
		{/snippet}
	</Modal>

	<!-- Diverged pull: git refused to pick a strategy, so the user does -->
	<Modal isOpen={divergedPull !== null} onClose={() => (divergedPull = null)} size="sm">
		{#snippet header()}
			<div class="flex items-center justify-between px-4 py-3 md:px-6 md:py-4">
				<div class="flex items-center gap-2.5">
					<Icon name="lucide:git-compare-arrows" class="w-5 h-5 text-violet-600" />
					<div>
						<h2 class="text-base font-bold text-slate-900 md:text-lg dark:text-slate-100">
							Branches Have Diverged
						</h2>
						<p class="text-xs text-slate-500 dark:text-slate-400">
							<span class="font-mono text-slate-700 dark:text-slate-300">{divergedPull?.branch ?? ''}</span>
							and {divergedPull?.remoteLabel ?? 'the remote'} both have new commits
						</p>
					</div>
				</div>
				<button
					type="button"
					class="rounded-lg p-1.5 text-slate-500 transition-colors hover:bg-violet-500/10 hover:text-slate-900 md:p-2 dark:hover:text-slate-100"
					onclick={() => (divergedPull = null)}
					title="Close diverged pull dialog"
					aria-label="Close diverged pull dialog"
				>
					<Icon name="lucide:x" class="w-4 h-4 md:w-5 md:h-5" />
				</button>
			</div>
		{/snippet}

		{#snippet children()}
			{@const ahead = divergedPull?.ahead ?? 0}
			{@const behind = divergedPull?.behind ?? 0}
			<div class="flex flex-col gap-2">
				<p class="text-sm text-slate-600 dark:text-slate-400">
					Your branch has {ahead} local commit{ahead === 1 ? '' : 's'} and the remote has {behind}
					commit{behind === 1 ? '' : 's'} you do not have. Choose how to bring them together:
				</p>
				<button
					type="button"
					class="flex items-start gap-3 rounded-lg border border-violet-500/30 bg-violet-500/5 px-3 py-2.5 text-left transition-colors hover:bg-violet-500/10 cursor-pointer"
					onclick={() => chooseDivergedStrategy('merge')}
				>
					<Icon name="lucide:git-merge" class="mt-0.5 w-4 h-4 shrink-0 text-violet-600" />
					<span class="flex flex-col">
						<span class="text-sm font-semibold text-slate-900 dark:text-slate-100">Merge <span class="font-normal text-xs text-slate-500">— recommended</span></span>
						<span class="text-xs text-slate-500 dark:text-slate-400">Keeps both histories and records a merge commit. Nothing is rewritten.</span>
					</span>
				</button>
				<button
					type="button"
					class="flex items-start gap-3 rounded-lg border border-slate-200 px-3 py-2.5 text-left transition-colors hover:bg-slate-100 dark:border-slate-700 dark:hover:bg-slate-800 cursor-pointer"
					onclick={() => chooseDivergedStrategy('rebase')}
				>
					<Icon name="lucide:git-pull-request-arrow" class="mt-0.5 w-4 h-4 shrink-0 text-slate-500" />
					<span class="flex flex-col">
						<span class="text-sm font-semibold text-slate-900 dark:text-slate-100">Rebase</span>
						<span class="text-xs text-slate-500 dark:text-slate-400">Replays your {ahead} commit{ahead === 1 ? '' : 's'} on top of the remote for a linear history. Local changes are stashed around it.</span>
					</span>
				</button>
				<button
					type="button"
					class="flex items-start gap-3 rounded-lg border border-red-500/30 px-3 py-2.5 text-left transition-colors hover:bg-red-500/10 cursor-pointer"
					onclick={() => chooseDivergedStrategy('force')}
				>
					<Icon name="lucide:arrow-down-to-line" class="mt-0.5 w-4 h-4 shrink-0 text-red-500" />
					<span class="flex flex-col">
						<span class="text-sm font-semibold text-red-600 dark:text-red-400">Force pull</span>
						<span class="text-xs text-slate-500 dark:text-slate-400">Drops your {ahead} local commit{ahead === 1 ? '' : 's'} and makes the branch match the remote exactly. You will see what is lost before anything happens.</span>
					</span>
				</button>
			</div>
		{/snippet}

		{#snippet footer()}
			<button
				type="button"
				class="cursor-pointer rounded-lg border border-slate-200 bg-transparent px-3 py-2 text-sm font-medium text-slate-600 transition-colors hover:bg-slate-100 dark:border-slate-700 dark:text-slate-400 dark:hover:bg-slate-800"
				onclick={() => (divergedPull = null)}
			>
				Cancel
			</button>
		{/snippet}
	</Modal>

	<GitReflogModal
		isOpen={showReflog}
		entries={reflogEntries}
		isLoading={isReflogLoading}
		busy={getGitOps(watchScope, reflogRepoPath ?? undefined).isBranching}
		onClose={() => (showReflog = false)}
		onCreateBranch={(hash, name) => void createBranchAtCommit(hash, name)}
		onCheckout={(hash) => {
			showReflog = false;
			checkoutCommit(hash, reflogRepoPath ?? undefined);
		}}
	/>

	<!-- Confirm Dialog -->
	<Dialog
		bind:isOpen={showConfirmDialog}
		onClose={closeConfirmDialog}
		type={confirmConfig.type}
		title={confirmConfig.title}
		message={confirmConfig.message}
		confirmText={confirmConfig.confirmText}
		cancelText={confirmConfig.cancelText}
		inputValue={confirmConfig.inputValue}
		inputPlaceholder={confirmConfig.inputPlaceholder}
		onConfirm={confirmConfig.onConfirm}
	/>
</div>
