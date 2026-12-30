/**
 * Git actions on one path — ignore it, stop tracking it, see its history,
 * see who changed each line. The Git panel's file rows offer all of them;
 * the Files panel's menu only the ignore ones, with the same choices, words
 * and messages.
 *
 * Paths here are workspace-relative with forward slashes, the way every
 * `git:*` request takes them.
 */

import ws from '$frontend/utils/ws';
import { debug } from '$shared/utils/logger';
import { baseNameOf, extensionOf, ignoreEntryFor, type IgnorePatternKind } from '$shared/utils/gitignore-pattern';
import type { GitIgnoreRule } from '$shared/types/git';
import type { FileNode } from '$shared/types/filesystem';
import { openRowMenu, type RowAction } from '$frontend/stores/ui/row-menu.svelte';
import { showError, showInfo, showSuccess, showWarning } from '$frontend/stores/ui/notification.svelte';
import { openFileHistory } from '$frontend/stores/ui/file-history.svelte';
import { setBlameFullFile } from '$frontend/stores/ui/blame.svelte';
import { revealFile } from '$frontend/stores/ui/file-peek.svelte';
import { projectState } from '$frontend/stores/core/projects.svelte';
import { noteGitStatusChange, refreshGitStatus } from '$frontend/stores/features/git-status.svelte';
import { refreshIgnoredPaths } from '$frontend/stores/features/ignored-paths.svelte';

export interface GitPathTarget {
	projectId: string;
	/** Workspace-relative, forward slashes. */
	path: string;
	isDirectory: boolean;
}

/** Runs after an action changed the repo — the Git panel reloads its own lists. */
type AfterChange = () => void | Promise<void>;

function errorMessage(err: unknown): string {
	return err instanceof Error ? err.message : 'Unknown error';
}

/** `.git/info/exclude` and a `.gitignore` write fire no `git:changed`, so ask again. */
async function refreshAfterChange(onDone?: AfterChange): Promise<void> {
	noteGitStatusChange();
	refreshGitStatus(0);
	refreshIgnoredPaths(0);
	await onDone?.();
}

/** Workspace-relative path of an absolute one under the current project. */
export function workspaceRelative(absolutePath: string): string | null {
	const base = projectState.currentProject?.path;
	if (!base || !absolutePath.startsWith(base)) return null;
	const relative = absolutePath.slice(base.length).replace(/^[/\\]+/, '').replace(/\\/g, '/');
	return relative || null;
}

/** Absolute path of a workspace-relative one under the current project. */
export function workspaceAbsolute(relativePath: string): string {
	const base = projectState.currentProject?.path ?? '';
	const sep = base.includes('\\') ? '\\' : '/';
	return `${base}${sep}${sep === '\\' ? relativePath.replace(/\//g, '\\') : relativePath}`;
}

async function ignorePath(
	target: GitPathTarget,
	kind: IgnorePatternKind,
	scope: 'shared' | 'local',
	untrack: boolean,
	onDone?: AfterChange
): Promise<void> {
	try {
		const result = await ws.http('git:ignore-path', {
			projectId: target.projectId,
			filePath: target.path,
			kind,
			scope,
			untrack
		});
		const entry = `"${result.entry}"`;
		if (!result.added && !result.untracked) {
			showInfo('Already ignored', `${entry} is already in ${result.file}.`);
		} else if (result.untracked) {
			showSuccess(
				'No longer tracked',
				`${result.added ? `Added ${entry} to` : `${entry} was already in`} ${result.file}. Git no longer tracks it: the files stay on disk, and your next commit removes them from the repository.`
			);
		} else if (result.stillTracked) {
			showWarning(
				'Ignored, but still tracked',
				`Added ${entry} to ${result.file}, but git already tracks this path, so it keeps showing changes. Use "Stop tracking & ignore" to take it out of the repository.`
			);
		} else {
			showSuccess('Ignored', `Added ${entry} to ${result.file}.`);
		}
		await refreshAfterChange(onDone);
	} catch (err) {
		debug.error('git', 'Failed to ignore path:', err);
		showError(untrack ? 'Could not stop tracking' : 'Could not ignore', errorMessage(err));
	}
}

/** The ways to ignore one path, for one ignore file. */
function patternItems(
	target: GitPathTarget,
	scope: 'shared' | 'local',
	untrack: boolean,
	onDone: AfterChange | undefined,
	withParentFolder: boolean
): RowAction[] {
	const name = baseNameOf(target.path);
	const noun = target.isDirectory ? 'folder' : 'file';
	const id = (suffix: string) => `ignore:${scope}:${suffix}`;
	const items: RowAction[] = [];

	const exact = ignoreEntryFor(target.path, 'path', target.isDirectory);
	if (exact) {
		items.push({ id: id('path'), label: `This ${noun} only`, icon: target.isDirectory ? 'lucide:folder' : 'lucide:file', hint: exact,
			run: () => void ignorePath(target, 'path', scope, untrack, onDone) });
	}

	// From the Git panel a new file is listed on its own even when its whole
	// folder is new — `git status -u` — so the folder is offered too.
	const parent = target.path.split('/').slice(0, -1).join('/');
	if (withParentFolder && parent) {
		const folderTarget = { ...target, path: parent, isDirectory: true };
		items.push({ id: id('folder'), label: 'Its whole folder', icon: 'lucide:folder', hint: ignoreEntryFor(parent, 'path', true) ?? undefined,
			run: () => void ignorePath(folderTarget, 'path', scope, untrack, onDone) });
	}

	const named = ignoreEntryFor(target.path, 'name', target.isDirectory);
	if (named) {
		items.push({ id: id('name'), label: `Any ${noun} named ${name}`, icon: 'lucide:type', hint: named,
			run: () => void ignorePath(target, 'name', scope, untrack, onDone) });
	}

	const byExtension = ignoreEntryFor(target.path, 'extension', target.isDirectory);
	if (byExtension) {
		items.push({ id: id('extension'), label: `Every .${extensionOf(name)} file`, icon: 'lucide:asterisk', hint: byExtension,
			run: () => void ignorePath(target, 'extension', scope, untrack, onDone) });
	}
	return items;
}

/**
 * "Add to .gitignore ▸", or "Stop tracking & ignore ▸" when git tracks the
 * path — a rule alone does nothing to a tracked file. Each lists the reaches
 * (this path, any path with this name, every `*.ext`), and "Only on this
 * machine ▸" the same reaches into `.git/info/exclude`, which is not committed.
 */
export function ignoreMenuAction(
	target: GitPathTarget & { tracked: boolean },
	options: { onDone?: AfterChange; withParentFolder?: boolean } = {}
): RowAction {
	const { onDone, withParentFolder = false } = options;
	const untrack = target.tracked;
	return {
		id: 'ignore',
		label: untrack ? 'Stop tracking & ignore' : 'Add to .gitignore',
		icon: 'lucide:eye-off',
		menuOnly: true,
		run: () => {},
		children: [
			...patternItems(target, 'shared', untrack, onDone, withParentFolder),
			{ separator: true },
			{
				id: 'ignore:local',
				label: 'Only on this machine',
				icon: 'lucide:laptop',
				run: () => {},
				children: [
					{ heading: 'Not committed · .git/info/exclude' },
					...patternItems(target, 'local', untrack, onDone, withParentFolder)
				]
			}
		]
	};
}

export async function stopIgnoring(target: GitPathTarget, onDone?: AfterChange): Promise<void> {
	try {
		const { removed, stillIgnoredBy } = await ws.http('git:unignore-path', { projectId: target.projectId, filePath: target.path });
		const done = `Removed "${removed.pattern}" from ${removed.source}.`;
		if (stillIgnoredBy) {
			showWarning('Still ignored', `${done} "${stillIgnoredBy.pattern}" in ${stillIgnoredBy.source}:${stillIgnoredBy.line} still ignores it.`);
		} else {
			showSuccess('No longer ignored', done);
		}
		await refreshAfterChange(onDone);
	} catch (err) {
		debug.error('git', 'Failed to remove ignore rule:', err);
		showError('Could not remove the rule', errorMessage(err));
	}
}

/**
 * For an ignored path: where the rule is, and removing it. The rule is shown
 * in the menu because removing it un-ignores everything else it matched too.
 */
export function ignoreRuleActions(rule: GitIgnoreRule, target: GitPathTarget, onDone?: AfterChange): RowAction[] {
	const actions: RowAction[] = [];
	const base = projectState.currentProject?.path;
	if (base && rule.sourcePath.startsWith(base)) {
		actions.push({ id: 'ignore-rule:open', label: `Open ${rule.source}`, icon: 'lucide:file-search', hint: `line ${rule.line}`, menuOnly: true,
			run: () => revealFile(rule.sourcePath, rule.line) });
	}
	if (rule.removable) {
		actions.push({ id: 'ignore-rule:remove', label: 'Remove this rule', icon: 'lucide:eye', hint: rule.pattern, menuOnly: true,
			run: () => void stopIgnoring(target, onDone) });
	}
	return actions;
}

export function historyAction(target: GitPathTarget): RowAction {
	return {
		id: 'history',
		label: target.isDirectory ? 'Folder history' : 'File history',
		icon: 'lucide:history',
		menuOnly: true,
		run: () => openFileHistory(target.path)
	};
}

/** Open the file with every line's author shown. */
export function blameAction(target: GitPathTarget): RowAction {
	return {
		id: 'blame',
		label: 'Who changed each line',
		icon: 'lucide:user-pen',
		menuOnly: true,
		run: () => {
			setBlameFullFile(true);
			revealFile(workspaceAbsolute(target.path));
		}
	};
}

/** What the Files panel's menu needs about one row: read when the menu opens. */
export interface FilesGitInfo {
	target: GitPathTarget;
	tracked: boolean;
	ignoredBy: GitIgnoreRule | null;
}

/** Null outside a git repository, or when git cannot answer. */
export async function readFilesGitInfo(file: FileNode): Promise<FilesGitInfo | null> {
	const projectId = projectState.currentProject?.id;
	const path = workspaceRelative(file.path);
	if (!projectId || !path) return null;
	try {
		const info = await ws.http('git:path-info', { projectId, filePath: path });
		if (!info.isRepo) return null;
		return { target: { projectId, path, isDirectory: info.isDirectory }, tracked: info.tracked, ignoredBy: info.ignoredBy };
	} catch (err) {
		debug.warn('git', 'Failed to read path info:', err);
		return null;
	}
}

/** The ignore choices — "Add to .gitignore" or "Stop tracking & ignore" — as a menu at a point. */
export function openIgnoreChoices(info: FilesGitInfo, title: string, x: number, y: number): void {
	const action = ignoreMenuAction({ ...info.target, tracked: info.tracked });
	openRowMenu(action.children ?? [], `${action.label} · ${title}`, x, y);
}

/** Take a path out of the index when a rule already ignores it. */
export async function stopTracking(target: GitPathTarget, onDone?: AfterChange): Promise<void> {
	try {
		await ws.http('git:untrack-path', { projectId: target.projectId, filePath: target.path });
		showSuccess('No longer tracked', 'Git no longer tracks it: the files stay on disk, and your next commit removes them from the repository.');
		await refreshAfterChange(onDone);
	} catch (err) {
		debug.error('git', 'Failed to stop tracking:', err);
		showError('Could not stop tracking', errorMessage(err));
	}
}
