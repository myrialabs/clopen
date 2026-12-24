import { existsSync, lstatSync, readdirSync, watch, type FSWatcher } from 'node:fs';
import { join } from 'node:path';
import { getUserHomeDir } from '$backend/utils/paths';
import { isTestRun } from '$backend/utils/env';
import { emitGitSyncChanged } from './events';

const IGNORED_NAMES = new Set(['.git', '.git.disabled', '.DS_Store']);
const watchers = new Map<string, FSWatcher>();
let watchedRoot = '';
let emitTimer: ReturnType<typeof setTimeout> | null = null;
let rebuildTimer: ReturnType<typeof setTimeout> | null = null;

function sharedSkillsRoot(): string {
	return join(getUserHomeDir(), '.agents', 'skills');
}

function closeWatchers(): void {
	for (const watcher of watchers.values()) watcher.close();
	watchers.clear();
}

function scheduleEmit(): void {
	if (emitTimer) clearTimeout(emitTimer);
	emitTimer = setTimeout(() => {
		emitTimer = null;
		emitGitSyncChanged();
	}, 180);
}

function scheduleRebuild(root: string): void {
	if (rebuildTimer) clearTimeout(rebuildTimer);
	rebuildTimer = setTimeout(() => {
		rebuildTimer = null;
		closeWatchers();
		watchDirectories(root);
	}, 200);
}

function watchDirectories(root: string): void {
	if (isTestRun() || !existsSync(root)) return;
	let rootStat;
	try {
		rootStat = lstatSync(root);
	} catch {
		return;
	}
	if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return;
	const pending = [root];
	while (pending.length) {
		const directory = pending.pop()!;
		if (watchers.has(directory)) continue;
		try {
			const watcher = watch(directory, { persistent: false }, (_eventType, filename) => {
				const name = filename?.toString();
				if (!name || !IGNORED_NAMES.has(name)) scheduleEmit();
				if (!name || _eventType === 'rename') scheduleRebuild(root);
			});
			watcher.on('error', () => scheduleRebuild(root));
			watchers.set(directory, watcher);
		} catch {
			continue;
		}
		let entries;
		try {
			entries = readdirSync(directory, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const entry of entries) {
			if (IGNORED_NAMES.has(entry.name) || !entry.isDirectory()) continue;
			const child = join(directory, entry.name);
			try {
				if (!lstatSync(child).isSymbolicLink()) pending.push(child);
			} catch {
				// The directory can disappear between readdir and lstat.
			}
		}
	}
}

export function startGitSyncSkillsWatcher(): void {
	if (isTestRun()) return;
	const root = sharedSkillsRoot();
	if (root === watchedRoot && watchers.size > 0) return;
	closeWatchers();
	watchedRoot = root;
	watchDirectories(root);
}
