/**
 * PtyKit backend bridge.
 *
 * Clopen adopts @myrialabs/ptykit wholesale for terminal PTY sessions: the core
 * `PtyKitManager` owns spawn + scrollback + serialized reattach + backend
 * auto-detect, and an embedded `PtyKitServer` speaks the PtyKit wire protocol.
 * There is no second WebSocket — the server is driven over Clopen's existing
 * app-wide socket via `handleFrame` (see `backend/ws/terminal/tunnel.ts`).
 *
 * - `namespace` = workspace scope key (project, or one of its worktrees).
 * - `authorize` bridges to Clopen's project-access check.
 */

import { sshAgent } from '$backend/ssh-keys/agent';
import { PtyKitManager } from '@myrialabs/ptykit/core';
import { createPtyKitServer } from '@myrialabs/ptykit/server';
import { projectQueries } from '$backend/database/queries';
import { isScopeOfProject, makeScopeKey, scopeProjectId } from '$shared/utils/workspace-scope';
import { writeScopeConfig } from '$backend/git/identity';
import { FILTERED_NAMES } from '$backend/utils/env';
import { pidsWithChildren } from '$shared/utils/process-tree';

/** Singleton session engine — replaces pty-session-manager + stream-manager. */
export const ptyKitManager = new PtyKitManager({
	scrollback: 5000,
	// Sessions live until the tab is killed; keep exited sessions briefly so a
	// refresh/reconnect can still replay their final screen (matches old 5-min window).
	idleTtl: null,
	retainExitedMs: 5 * 60_000,
	// A flood (a build, a dev server's log) is held to one frame per window;
	// the first chunk after a pause still goes out at once, so typing is not.
	outputCoalesceMs: 16,
	// PtyKit's sanitize knows only runtime pollution; `exclude` adds Clopen's
	// own server variables, so a `bun run dev` typed here does not start from
	// this server's CLOPEN_PORT. The terminal variables (TERM, COLORTERM,
	// LANG…) are PtyKit's defaults.
	env: { sanitize: true, exclude: [...FILTERED_NAMES] }
});

/**
 * Embedded WebSocket server over the manager. No HTTP/Bun mounting — Clopen's
 * tunnel feeds it frames and supplies per-connection `send`. `authorize` enforces
 * project access. The room is the workspace scope, which carries awareness (tabs
 * opened or closed on any device); a session's output goes only to the devices
 * that have that tab mounted (PtyKit 0.1.0).
 */
export const ptyKitServer = createPtyKitServer(ptyKitManager, {
	room: (ctx) => ctx.namespace,
	authorize: (ctx) => {
		const userId = ctx.conn.data.userId;
		if (typeof userId !== 'string' || !userId) return false;
		// The namespace separates worktrees; access is still the project's call.
		const allowed = projectQueries.isListed(scopeProjectId(ctx.namespace));
		if (allowed) knownNamespaces.add(ctx.namespace);
		return allowed;
	},
	/**
	 * The shell inherits the git identity of the project it belongs to. Without this a `git commit` typed into the terminal would
	 * use the machine's identity while the same commit from the Git panel used
	 * the chosen one — the same repository, two different authors.
	 *
	 * Pointed at a FILE rather than given the `GIT_CONFIG_*` block the other
	 * surfaces use. A shell lives for hours and its environment is fixed at
	 * spawn, so an inlined identity goes stale the moment the project switches
	 * accounts — silently, since the tab keeps working. Git re-reads a config
	 * file on every invocation, so the switch reaches tabs that are already open.
	 * See `backend/git/identity/scope-config.ts`.
	 *
	 * `GIT_CONFIG_GLOBAL` is only set when the file was actually written: it
	 * REPLACES `~/.gitconfig`, so aiming it at a missing path would take the
	 * user's own global config away from every git command in the terminal.
	 */
	env: async (ctx): Promise<Record<string, string>> => {
		const path = await writeScopeConfig(scopeProjectId(ctx.namespace));
		// Stored SSH keys reach `ssh`/`git` here through the Clopen agent.
		return { ...sshAgent.env(), ...(path ? { GIT_CONFIG_GLOBAL: path } : {}) };
	}
});

/**
 * Namespaces this process has served. PtyKit lists sessions per namespace only,
 * so reaping a whole project needs the set of its workspace scopes.
 */
const knownNamespaces = new Set<string>();

/** Kill every session in one namespace. */
function killNamespace(namespace: string): number {
	let killed = 0;
	for (const session of ptyKitManager.list(namespace)) {
		ptyKitManager.killSession(session.sessionId, 'SIGKILL');
		killed++;
	}
	return killed;
}

/**
 * Kill every PTY session belonging to a project, across the main tree and all
 * of its worktrees. Used on project delete/remove to reap orphaned shells.
 */
export function cleanupProjectSessions(projectId: string): number {
	let killed = 0;
	for (const namespace of knownNamespaces) {
		if (!isScopeOfProject(namespace, projectId)) continue;
		killed += killNamespace(namespace);
		knownNamespaces.delete(namespace);
	}
	return killed;
}

/** Shells still running anywhere — what a server restart would end. */
export function countLiveSessions(): number {
	return liveSessions().length;
}

/**
 * Shells running a command right now (a dev server, `ping`, a build) — what a
 * restart would actually interrupt. A shell waiting at its prompt loses
 * nothing that matters: its tab comes back with a fresh one. Where that
 * cannot be told (Windows), every live shell counts.
 */
export function countBusySessions(): number {
	const live = liveSessions();
	if (live.length === 0) return 0;
	const busy = pidsWithChildren(live.map((session) => session.pid));
	return busy ? live.filter((session) => busy.has(session.pid)).length : live.length;
}

function liveSessions() {
	const sessions = [];
	for (const namespace of knownNamespaces) {
		sessions.push(...ptyKitManager.list(namespace).filter((session) => session.status === 'active'));
	}
	return sessions;
}

/**
 * Shells still running in a project's main tree. Worktrees are left out: they
 * live in their own folders, which a rename of the project folder never moves.
 */
export function countLiveMainTreeSessions(projectId: string): number {
	return ptyKitManager.list(makeScopeKey(projectId)).filter((session) => session.status === 'active').length;
}

/** Kill every PTY session in a project's main tree, leaving its worktrees alone. */
export function cleanupMainTreeSessions(projectId: string): number {
	const namespace = makeScopeKey(projectId);
	const killed = killNamespace(namespace);
	knownNamespaces.delete(namespace);
	return killed;
}

/** Kill every PTY session inside one worktree — used when it is deleted. */
export function cleanupWorktreeSessions(projectId: string, worktreeId: string): number {
	const namespace = makeScopeKey(projectId, worktreeId);
	const killed = killNamespace(namespace);
	knownNamespaces.delete(namespace);
	return killed;
}
