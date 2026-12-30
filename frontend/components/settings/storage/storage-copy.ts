/** Labels for Settings → Storage. The server sends ids; what they are called lives here. */

import type { CleanupActionId, CleanupResult, StorageCategoryId } from '$shared/types/storage';
import { addNotification } from '$frontend/stores/ui/notification.svelte';
import { formatBytes, isSpent, runCleanup, storageStore } from '$frontend/stores/features/storage.svelte';
import type { EngineType } from '$shared/types/unified';
import type { IconName } from '$shared/types/ui/icons';
import { getEngineInfo } from '$shared/constants/engines';

export const CATEGORY_COPY: Record<StorageCategoryId, { label: string; hint: string; color: string }> = {
	chats: { label: 'Chats', hint: 'Conversations and settings (app.db)', color: 'bg-violet-500' },
	'engine-transcripts': { label: 'Session files', hint: 'Each agent’s copy of a chat, used to resume it', color: 'bg-blue-500' },
	'engine-caches': { label: 'Agent files', hint: 'Downloads, logs, plugins and sign-ins of each agent', color: 'bg-cyan-500' },
	snapshots: { label: 'Restore points', hint: 'Saved file contents so a chat can undo its changes', color: 'bg-amber-500' },
	attachments: { label: 'Attachments', hint: 'Files attached to chats, each stored once', color: 'bg-orange-500' },
	worktrees: { label: 'Worktrees', hint: 'Copies of projects. Cloned copies share most space with the project', color: 'bg-emerald-500' },
	'preview-profiles': { label: 'Preview browser', hint: 'Sign-ins, site data and cache of the preview browser', color: 'bg-pink-500' },
	stack: { label: 'Installed tools', hint: 'Agents and runtimes installed by Clopen', color: 'bg-slate-500' },
	other: { label: 'Other', hint: 'Binaries, notes, terminal history', color: 'bg-slate-400' }
};

/**
 * What a cleanup costs, in the user's terms. Decides where a row sits, its dot
 * colour and what "Free up space" runs (only `safe`).
 */
export type CleanupGroup = 'safe' | 'returns' | 'permanent';

export const GROUP_COPY: Record<CleanupGroup, { label: string; dot: string }> = {
	safe: { label: 'Safe to remove', dot: 'bg-emerald-500' },
	returns: { label: 'Comes back when needed', dot: 'bg-amber-500' },
	permanent: { label: 'Can’t be undone', dot: 'bg-red-500' }
};

/** What a cleanup keeps and removes, shown as a list in its confirmation. */
export interface CleanupEffects {
	keep: string[];
	lose: string[];
	/** One extra line, e.g. a pause. */
	note?: string;
}

/**
 * Every action's words. `label` ≤ 3 words; `description` ≤ 6 and says on its
 * own what the row removes — there is no ⓘ to fall back on. `effects` is what
 * a confirmation lists; safe actions run without one. No internal names:
 * transcripts are "session files", checkpoints "undo data", compacting
 * "reclaiming".
 */
export const ACTION_COPY: Record<CleanupActionId, {
	label: string; description: string; icon: IconName; group: CleanupGroup; button: string; effects?: CleanupEffects;
}> = {
	'orphan-transcripts': {
		label: 'Unused session files', description: 'Left behind by deleted chats', group: 'safe', button: 'Remove', icon: 'lucide:file-x'
	},
	'dedupe-transcripts': {
		label: 'Duplicate session files', description: 'Extra copies of the same chat', group: 'safe', button: 'Remove', icon: 'lucide:copy'
	},
	'orphan-snapshots': {
		label: 'Unused undo data', description: 'File copies no chat needs', group: 'safe', button: 'Remove', icon: 'lucide:history'
	},
	'orphan-attachments': {
		label: 'Unused attachments', description: 'Files no chat uses', group: 'safe', button: 'Remove', icon: 'lucide:paperclip'
	},
	'orphan-profiles': {
		label: 'Leftover browser data', description: 'From deleted projects', group: 'safe', button: 'Remove', icon: 'lucide:globe'
	},
	'orphan-worktree-dirs': {
		label: 'Leftover copy folders', description: 'From removed worktrees', group: 'safe', button: 'Remove', icon: 'lucide:folder-x'
	},
	'legacy-engine-data': {
		label: 'Old agent data', description: 'Data agents no longer read', group: 'safe', button: 'Remove', icon: 'lucide:archive'
	},
	'engine-logs': {
		label: 'Old logs', description: 'Logs older than 7 days', group: 'safe', button: 'Remove', icon: 'lucide:scroll-text'
	},
	'empty-chats': {
		label: 'Empty chats', description: 'Chats that were never used', group: 'safe', button: 'Remove', icon: 'lucide:message-square-dashed'
	},
	'browser-cache': {
		label: 'Preview cache', description: 'Preview loads slower once', group: 'returns', button: 'Clear', icon: 'lucide:brush-cleaning',
		effects: { lose: ['Cached pages and scripts'], keep: ['Sign-ins and site data'] }
	},
	// What agents fetched while working (models, Python packages) — never
	// Clopen's own files; memory's model lives in Stack, not here.
	'tool-caches': {
		label: 'Agent downloads', description: 'Models and packages agents fetched', group: 'returns', button: 'Clear', icon: 'lucide:package',
		effects: {
			lose: ['Models and package caches agents downloaded'],
			keep: ['Clopen and memory files', 'Installed Pythons, tools and sign-ins'],
			note: 'Downloaded again if a task needs them.'
		}
	},
	'compact-database': {
		label: 'Database space', description: 'Gives free space back to disk', group: 'returns', button: 'Reclaim', icon: 'lucide:database',
		effects: { lose: [], keep: ['All chats and settings'], note: 'The first time, Clopen pauses about a minute.' }
	},
	'stale-worktrees': {
		label: 'Old worktrees', description: 'Project copies not opened lately', group: 'permanent', button: 'Review', icon: 'lucide:git-branch',
		effects: { lose: ['Copies with no unsaved changes', 'Build output inside them'], keep: ['Copies with unsaved changes'] }
	},
	'project-profiles': {
		label: 'Preview sign-ins', description: 'Signs the preview out of sites', group: 'returns', button: 'Clear', icon: 'lucide:eraser',
		effects: { lose: ['Preview sign-ins and site data'], keep: ['Your project files'] }
	},
	'slim-old-chats': {
		label: 'Clean up chats', description: 'Removes screenshots, keeps messages', group: 'permanent', button: 'Clean up', icon: 'lucide:scissors'
	},
	'delete-old-chats': {
		label: 'Delete chats', description: 'Removes chats completely', group: 'permanent', button: 'Delete', icon: 'lucide:trash-2'
	},
	'delete-all-chats': {
		label: 'Delete all chats', description: 'Every chat, then reclaims space', group: 'permanent', button: 'Delete all', icon: 'lucide:trash'
	}
};

/** What cleaning chats keeps and removes, for the one chat dialog. */
export const CHAT_EFFECTS: Record<'shrink' | 'delete', CleanupEffects> = {
	shrink: { keep: ['Every message'], lose: ['Screenshots and long tool output', 'The undo for file changes'] },
	delete: { keep: ['Memory'], lose: ['The whole chat'] }
};

export function engineLabel(engine: EngineType): string {
	return getEngineInfo(engine)?.name ?? engine;
}

export function formatRelative(iso: string | null): string {
	if (!iso) return 'never';
	const diff = Date.now() - Date.parse(iso);
	if (!Number.isFinite(diff)) return 'never';
	const minutes = Math.round(diff / 60_000);
	if (minutes < 1) return 'just now';
	if (minutes < 60) return `${minutes} min ago`;
	const hours = Math.round(minutes / 60);
	if (hours < 24) return `${hours} h ago`;
	const days = Math.round(hours / 24);
	if (days < 60) return `${days} d ago`;
	return `${Math.round(days / 30)} mo ago`;
}

/**
 * Tell the user what a cleanup did, in what the disk gained. When the database
 * now holds free pages only compacting returns, say so and offer it: deleting
 * chats used to report "Freed 500 MB" while the disk gained nothing.
 */
export function notifyResult(label: string, result: CleanupResult): void {
	const compactable = result.compactableBytes ?? 0;
	const firstCompaction = !storageStore.report?.database.incrementalVacuum;
	const compactHint = compactable > 0
		? ` ${formatBytes(compactable)} more can be reclaimed${firstCompaction ? ' (pauses about a minute)' : ''}.`
		: '';
	const actions = compactable > 0 && result.action !== 'compact-database'
		? [{ label: 'Reclaim now', action: () => void compactNow() }]
		: undefined;
	const items = `${result.items} item${result.items === 1 ? '' : 's'}`;

	if (result.errors.length > 0) {
		addNotification({
			type: 'warning',
			title: label,
			message: `Freed ${formatBytes(result.freedBytes)} · ${items} · ${result.errors.length} problem(s): ${result.errors[0]}${compactHint}`,
			duration: 10_000,
			actions
		});
	} else if (result.skippedReason && result.items === 0) {
		addNotification({ type: 'info', title: label, message: result.skippedReason, duration: 7000 });
	} else {
		addNotification({
			type: 'success',
			title: label,
			message: `Freed ${formatBytes(result.freedBytes)} · ${items}${result.skippedReason ? ` · ${result.skippedReason}` : ''}.${compactHint}`,
			duration: compactable > 0 ? 12_000 : 5000,
			actions
		});
	}
}

async function compactNow(): Promise<void> {
	try {
		notifyResult(ACTION_COPY['compact-database'].label, await runCleanup({ action: 'compact-database' }));
	} catch (error) {
		addNotification({
			type: 'error',
			title: ACTION_COPY['compact-database'].label,
			message: error instanceof Error ? error.message : 'Compacting failed',
			duration: 6000
		});
	}
}

/** The actions "Free up space" runs: the safe group, where there is something. */
export function safePending(): CleanupActionId[] {
	const report = storageStore.report;
	if (!report) return [];
	return report.estimates
		.filter(estimate => ACTION_COPY[estimate.action]?.group === 'safe' && estimate.items > 0 && !isSpent({ action: estimate.action }))
		.map(estimate => estimate.action);
}

/** What "Free up space" would free, from the last scan. */
export function safePendingBytes(): number {
	const pending = new Set(safePending());
	return (storageStore.report?.estimates ?? []).filter(estimate => pending.has(estimate.action)).reduce((total, e) => total + e.bytes, 0);
}

/** Run every safe cleanup that has something, one after another, and report once. */
export async function freeUpSpace(): Promise<void> {
	let freed = 0;
	let items = 0;
	const problems: string[] = [];
	try {
		for (const action of safePending()) {
			const result = await runCleanup({ action });
			freed += result.freedBytes;
			items += result.items;
			problems.push(...result.errors);
		}
		addNotification({
			type: problems.length > 0 ? 'warning' : 'success',
			title: 'Free up space',
			message: `Freed ${formatBytes(freed)} · ${items} item${items === 1 ? '' : 's'}${problems.length > 0 ? ` · ${problems.length} problem(s): ${problems[0]}` : ''}`,
			duration: 6000
		});
	} catch (error) {
		addNotification({ type: 'error', title: 'Free up space', message: error instanceof Error ? error.message : 'Cleanup failed', duration: 6000 });
	}
}
