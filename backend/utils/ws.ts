/**
 * Backend WebSocket Server Singleton - Optimized
 *
 * High-performance WebSocket event emitter with:
 * - Room-based architecture for O(1) project/user lookup
 * - Stable connection identity via WeakMap on raw Bun ServerWebSocket
 * - External state storage (not on ephemeral Elysia wrapper objects)
 * - Backpressure handling to prevent OOM
 * - Connection health monitoring
 * - Clean emit API: ws.emit.project(), ws.emit.user(), ws.emit.global()
 *
 * CRITICAL: Elysia creates NEW ElysiaWS wrapper objects per handler call.
 * We use `(ws as any).raw` (the underlying persistent Bun ServerWebSocket)
 * as a stable identity key via WeakMap, and store all connection state
 * in external Maps (connectionState). No properties are set on the wrapper.
 *
 * Usage:
 * ```ts
 * import { ws } from '$backend/utils/ws'
 *
 * // Project-specific event
 * ws.emit.project(projectId, 'terminal:output', { content });
 *
 * // User-specific event
 * ws.emit.user(userId, 'chat:error', { error });
 *
 * // System-wide event
 * ws.emit.global('system:update', { version });
 * ```
 */

import type { WSAPI } from '$backend/ws';
import type { WSConnection } from '$shared/utils/ws-server';
import { encodeBinaryMessage, isBinaryAction } from '$shared/utils/ws-server';
import { debug } from '$shared/utils/logger';
import { blockedAddress } from '$backend/auth/ip-allowlist';
import { accessFromConnection, clientIpFromConnection } from './client-ip';
import { sendBinary, sendText } from './ws-wire';

/** The action of a serialized `{"action":"…",…}` event, for the traffic meter. */
function actionOf(message: string): string {
	const match = /^\{"action":"([^"]+)"/.exec(message);
	return match ? match[1] : 'unknown';
}

/**
 * Metrics for monitoring
 */
interface WSMetrics {
	totalConnections: number;
	activeProjects: number;
	activeUsers: number;
	totalEmits: number;
}

/**
 * External connection state (stored separately from ephemeral ws wrappers)
 */
interface ConnectionState {
	userId: string | null;
	projectId: string | null;
	/** Worktree this connection is viewing; null = the main project tree */
	worktreeId: string | null;
	/** Chat session IDs this connection is subscribed to */
	chatSessionIds: Set<string>;
	/** Cleanup functions called automatically on unregister (connection close) */
	cleanups: Set<() => void>;
	/** Whether this connection has been authenticated */
	authenticated: boolean;
	/** Hash of the session token used for this connection */
	sessionTokenHash: string | null;
	/** Epoch ms of the last DB session re-validation (throttles the auth-gate check). */
	lastSessionCheck: number;
	/** Whether this is the user's own browser on this machine (backend/auth/access.ts); read once. */
	local: boolean | null;
}

/**
 * High-Performance WebSocket Server Manager
 *
 * Uses WeakMap<rawSocket, wsId> for stable identity across Elysia wrapper instances,
 * and external Maps for all connection state (userId, projectId).
 */
class WSServer {
	/** All connections by ID */
	private connections = new Map<string, WSConnection>();

	/** Raw Bun ServerWebSocket → wsId for stable identity across wrapper instances */
	private rawToId = new WeakMap<object, string>();

	/** External connection state (userId, projectId) keyed by wsId */
	private connectionState = new Map<string, ConnectionState>();

	/** Room-based: Project ID → Map<wsId, WSConnection> */
	private projectRooms = new Map<string, Map<string, WSConnection>>();

	/** Room-based: User ID → Map<wsId, WSConnection> */
	private userConnections = new Map<string, Map<string, WSConnection>>();

	/** Room-based: Chat Session ID → Map<wsId, WSConnection> */
	private chatSessionRooms = new Map<string, Map<string, WSConnection>>();

	/**
	 * Virtual connections — an identity with no socket behind it, so a caller
	 * that is not a browser (a chat app, later an MCP client) can run a route
	 * through the SAME router, auth gate and validation a tab goes through.
	 * Kept out of `connections` and every room on purpose: a virtual caller is
	 * not "online", must not show in presence, and must not receive broadcasts.
	 */
	private virtualIds = new Set<string>();

	/** Metrics tracking */
	private metrics: WSMetrics = {
		totalConnections: 0,
		activeProjects: 0,
		activeUsers: 0,
		totalEmits: 0
	};

	/**
	 * Resolve stable wsId from any ws wrapper using the raw Bun ServerWebSocket.
	 * Returns null if the connection has never been registered.
	 */
	private resolveId(conn: WSConnection): string | null {
		const raw = (conn as any).raw;
		if (!raw) return null;
		return this.rawToId.get(raw) ?? null;
	}

	/**
	 * Register a WebSocket connection (idempotent based on raw socket identity).
	 * Called automatically by Elysia WebSocket plugin on connection open.
	 * Also called lazily by ensureRegistered() if a message arrives before
	 * the async open handler completes (race condition with await import).
	 */
	register(conn: WSConnection): string {
		// Check if already registered via raw socket identity
		const existingId = this.resolveId(conn);
		if (existingId && this.connections.has(existingId)) {
			// Update stored wrapper reference (so room maps point to latest wrapper)
			this.connections.set(existingId, conn);
			return existingId;
		}

		// New connection: create fresh registration
		const raw = (conn as any).raw;
		if (!raw) {
			throw new Error('No raw socket found on ws wrapper - cannot register connection');
		}

		const id = crypto.randomUUID();
		this.rawToId.set(raw, id);
		this.connections.set(id, conn);
		this.connectionState.set(id, { userId: null, projectId: null, worktreeId: null, chatSessionIds: new Set(), cleanups: new Set(), authenticated: false, sessionTokenHash: null, lastSessionCheck: 0, local: null });

		this.metrics.totalConnections = this.connections.size;
		debug.log('websocket', `Connection registered: ${id} (total: ${this.connections.size})`);
		return id;
	}

	/**
	 * Ensure a connection is registered, hydrated, and return its wsId.
	 * Handles the race condition where message handlers fire before the async
	 * open handler completes its await import('$backend/utils/ws').
	 */
	private ensureRegistered(conn: WSConnection): string {
		const existingId = this.resolveId(conn);
		if (existingId && this.virtualIds.has(existingId)) return existingId;
		if (existingId && this.connections.has(existingId)) {
			this.connections.set(existingId, conn);
			return existingId;
		}
		return this.register(conn);
	}

	/**
	 * Unregister a WebSocket connection.
	 * Called automatically on connection close.
	 * Runs all registered cleanup functions before removing state.
	 */
	unregister(conn: WSConnection): void {
		const id = this.resolveId(conn);
		if (!id) return;

		// Get state from external storage (NOT from wrapper which may be stale)
		const state = this.connectionState.get(id);
		const wasAuthenticated = state?.authenticated === true;

		// Run all registered cleanup functions
		if (state?.cleanups.size) {
			for (const cleanup of state.cleanups) {
				try {
					cleanup();
				} catch (err) {
					debug.warn('websocket', `Cleanup error for connection ${id}:`, err);
				}
			}
			debug.log('websocket', `Ran ${state.cleanups.size} cleanup(s) for connection ${id}`);
		}

		// Remove from project room
		const projectId = state?.projectId;
		if (projectId) {
			const room = this.projectRooms.get(projectId);
			if (room) {
				room.delete(id);
				if (room.size === 0) {
					this.projectRooms.delete(projectId);
				}
			}
		}

		// Remove from all chat session rooms
		if (state?.chatSessionIds) {
			for (const csId of state.chatSessionIds) {
				const csRoom = this.chatSessionRooms.get(csId);
				if (csRoom) {
					csRoom.delete(id);
					if (csRoom.size === 0) {
						this.chatSessionRooms.delete(csId);
					}
				}
			}
		}

		// Remove from user connections
		const userId = state?.userId;
		if (userId) {
			const userConns = this.userConnections.get(userId);
			if (userConns) {
				userConns.delete(id);
				if (userConns.size === 0) {
					this.userConnections.delete(userId);
				}
			}
		}

		// Clean up all state
		this.connections.delete(id);
		this.connectionState.delete(id);

		// Clean up raw socket mapping
		const raw = (conn as any).raw;
		if (raw) {
			this.rawToId.delete(raw);
		}

		this.metrics.totalConnections = this.connections.size;
		this.metrics.activeProjects = this.projectRooms.size;
		this.metrics.activeUsers = this.userConnections.size;

		debug.log('websocket', `Connection unregistered: ${id} (total: ${this.connections.size})`);

		// A device went offline — refresh Remote Access counts/lists everywhere.
		if (wasAuthenticated) {
			this.notifyPresenceChanged();
		}
	}

	/**
	 * Register a cleanup function for a connection.
	 * Will be called automatically when the connection is unregistered (closed).
	 * Uses raw socket identity so it works across Elysia wrapper instances.
	 */
	addCleanup(conn: WSConnection, cleanup: () => void): void {
		const wsId = this.ensureRegistered(conn);
		const state = this.connectionState.get(wsId);
		state?.cleanups.add(cleanup);
	}

	/**
	 * Remove a previously registered cleanup function.
	 */
	removeCleanup(conn: WSConnection, cleanup: () => void): void {
		const id = this.resolveId(conn);
		if (!id) return;
		const state = this.connectionState.get(id);
		state?.cleanups.delete(cleanup);
	}

	/**
	 * Set user ID for a connection.
	 * Tracks which account this connection signed in as (for emit.user / emit.signedIn).
	 */
	setUser(conn: WSConnection, userId: string | null): void {
		const wsId = this.ensureRegistered(conn);

		// Get OLD userId from external state (NOT from wrapper which may be stale)
		const state = this.connectionState.get(wsId);
		const oldUserId = state?.userId;

		// Remove from old user group by ID
		if (oldUserId && oldUserId !== userId) {
			const oldUserConns = this.userConnections.get(oldUserId);
			if (oldUserConns) {
				oldUserConns.delete(wsId);
				if (oldUserConns.size === 0) {
					this.userConnections.delete(oldUserId);
				}
			}
		}

		// Update connection state
		if (state) {
			state.userId = userId;
		}

		// Add to new user group by ID (Map.set replaces if same key → no duplicates)
		if (userId) {
			if (!this.userConnections.has(userId)) {
				this.userConnections.set(userId, new Map());
			}
			this.userConnections.get(userId)!.set(wsId, conn);
		}

		this.metrics.activeUsers = this.userConnections.size;
		debug.log('websocket', `Connection ${wsId} set to user: ${userId}`);
	}

	/**
	 * Get user ID for a connection.
	 * Throws if not set - ensures single source of truth.
	 * Client must call ws:set-context before sending events.
	 */
	getUserId(conn: WSConnection): string {
		const id = this.resolveId(conn);
		if (!id) {
			throw new Error('Connection not registered. Cannot resolve userId.');
		}
		const userId = this.connectionState.get(id)?.userId;
		if (!userId) {
			throw new Error('No userId on connection. Client must call ws:set-context first.');
		}
		return userId;
	}

	/**
	 * Set current project for a connection.
	 * Moves connection between project rooms efficiently using ID-based lookup.
	 */
	setProject(conn: WSConnection, projectId: string | null): void {
		const wsId = this.ensureRegistered(conn);

		// Get OLD projectId from external state (NOT from wrapper which may be stale)
		const state = this.connectionState.get(wsId);
		const oldProjectId = state?.projectId;

		// Remove from old project room by ID
		if (oldProjectId && oldProjectId !== projectId) {
			const oldRoom = this.projectRooms.get(oldProjectId);
			if (oldRoom) {
				oldRoom.delete(wsId);
				if (oldRoom.size === 0) {
					this.projectRooms.delete(oldProjectId);
				}
			}
		}

		// Update connection state
		if (state) {
			state.projectId = projectId;
			// A worktree belongs to one project; carrying it across would point
			// the connection at a tree the new project does not own.
			if (oldProjectId !== projectId) state.worktreeId = null;
		}

		// Add to new project room by ID (Map.set replaces if same key → no duplicates)
		if (projectId) {
			if (!this.projectRooms.has(projectId)) {
				this.projectRooms.set(projectId, new Map());
			}
			this.projectRooms.get(projectId)!.set(wsId, conn);
		}

		this.metrics.activeProjects = this.projectRooms.size;
		debug.log('websocket', `Connection ${wsId} set to project: ${projectId}`);
	}

	/** Set the worktree this connection is viewing (null = main tree). */
	setWorktree(conn: WSConnection, worktreeId: string | null): void {
		const wsId = this.ensureRegistered(conn);
		const state = this.connectionState.get(wsId);
		if (state) state.worktreeId = worktreeId;
		debug.log('websocket', `Connection ${wsId} set to worktree: ${worktreeId ?? 'main'}`);
	}

	/** Worktree this connection is viewing, or null for the main project tree. */
	getWorktreeId(conn: WSConnection): string | null {
		const id = this.resolveId(conn);
		if (!id) return null;
		return this.connectionState.get(id)?.worktreeId ?? null;
	}

	/**
	 * Get project ID for a connection.
	 * Throws if not set - ensures single source of truth.
	 * Client must call ws:set-context before sending events.
	 */
	getProjectId(conn: WSConnection): string {
		const id = this.resolveId(conn);
		if (!id) {
			throw new Error('Connection not registered. Cannot resolve projectId.');
		}
		const projectId = this.connectionState.get(id)?.projectId;
		if (!projectId) {
			throw new Error('No projectId on connection. Client must call ws:set-context first.');
		}
		return projectId;
	}

	/**
	 * Join a chat session room.
	 * A connection can be in multiple chat session rooms simultaneously,
	 * but typically only one at a time (leave old before joining new).
	 */
	joinChatSession(conn: WSConnection, chatSessionId: string): void {
		const wsId = this.ensureRegistered(conn);
		const state = this.connectionState.get(wsId);

		if (!state) return;

		// Add to chat session room
		if (!this.chatSessionRooms.has(chatSessionId)) {
			this.chatSessionRooms.set(chatSessionId, new Map());
		}
		this.chatSessionRooms.get(chatSessionId)!.set(wsId, conn);

		// Track on connection state
		state.chatSessionIds.add(chatSessionId);

		debug.log('websocket', `Connection ${wsId} joined chat session: ${chatSessionId}`);
	}

	/**
	 * Leave a chat session room.
	 */
	leaveChatSession(conn: WSConnection, chatSessionId: string): void {
		const wsId = this.resolveId(conn);
		if (!wsId) return;

		const state = this.connectionState.get(wsId);
		if (state) {
			state.chatSessionIds.delete(chatSessionId);
		}

		const room = this.chatSessionRooms.get(chatSessionId);
		if (room) {
			room.delete(wsId);
			if (room.size === 0) {
				this.chatSessionRooms.delete(chatSessionId);
			}
		}

		debug.log('websocket', `Connection ${wsId} left chat session: ${chatSessionId}`);
	}

	/**
	 * Leave all chat session rooms for a connection.
	 */
	leaveAllChatSessions(conn: WSConnection): void {
		const wsId = this.resolveId(conn);
		if (!wsId) return;

		const state = this.connectionState.get(wsId);
		if (!state) return;

		for (const csId of state.chatSessionIds) {
			const room = this.chatSessionRooms.get(csId);
			if (room) {
				room.delete(wsId);
				if (room.size === 0) {
					this.chatSessionRooms.delete(csId);
				}
			}
		}
		state.chatSessionIds.clear();
	}

	/**
	 * Get raw connection state for a connection.
	 * Used internally by ws:set-context to read back current values.
	 */
	getConnectionState(conn: WSConnection): ConnectionState | undefined {
		const id = this.resolveId(conn);
		if (!id) return undefined;
		return this.connectionState.get(id);
	}

	/**
	 * Get the stable connection id for a connection, or null if not registered.
	 * Exposed so services (e.g. the file watcher) can reference-count viewers
	 * per connection without duplicating room bookkeeping.
	 */
	getConnectionId(conn: WSConnection): string | null {
		return this.resolveId(conn);
	}

	/**
	 * Set authentication state for a connection.
	 * Called by auth handlers after successful login/setup/device claim.
	 */
	setAuth(conn: WSConnection, userId: string, sessionTokenHash: string): void {
		const wsId = this.ensureRegistered(conn);
		const state = this.connectionState.get(wsId);
		if (state) {
			state.authenticated = true;
			state.sessionTokenHash = sessionTokenHash;
		}
		// Also set userId via existing method (handles room management)
		this.setUser(conn, userId);
		debug.log('websocket', `Connection ${wsId} authenticated: userId=${userId}`);
		// A device just came online — refresh Remote Access counts/lists everywhere.
		this.notifyPresenceChanged();
	}

	/**
	 * Open a virtual connection acting as `userId`, viewing `projectId`. Authenticated by construction — the caller vouches for the
	 * identity (a chat app proved it by pairing) — and never registered in any
	 * room. Always pair with `closeVirtualConnection()`.
	 */
	openVirtualConnection(identity: { userId: string; projectId?: string | null }): WSConnection {
		const raw = {};
		const id = `virtual-${crypto.randomUUID()}`;
		const conn = { raw, readyState: 1, send: () => {}, close: () => {} } as unknown as WSConnection;
		this.rawToId.set(raw, id);
		this.virtualIds.add(id);
		this.connectionState.set(id, {
			userId: identity.userId,
			projectId: identity.projectId ?? null,
			worktreeId: null,
			chatSessionIds: new Set(),
			cleanups: new Set(),
			authenticated: true,
			sessionTokenHash: null,
			lastSessionCheck: Date.now(),
			local: false
		});
		return conn;
	}

	/** Run a virtual connection's cleanups and forget it. */
	closeVirtualConnection(conn: WSConnection): void {
		const id = this.resolveId(conn);
		if (!id || !this.virtualIds.has(id)) return;
		const state = this.connectionState.get(id);
		for (const cleanup of state?.cleanups ?? []) {
			try {
				cleanup();
			} catch (err) {
				debug.warn('websocket', `Cleanup error for virtual connection ${id}:`, err);
			}
		}
		this.connectionState.delete(id);
		this.virtualIds.delete(id);
	}

	/** Browser tabs connected right now. Virtual connections (chat apps) are not sockets and are not counted. */
	connectedClientCount(): number {
		return this.connections.size;
	}

	isVirtual(conn: WSConnection): boolean {
		const id = this.resolveId(conn);
		return Boolean(id && this.virtualIds.has(id));
	}

	/**
	 * Check if a connection is authenticated.
	 */
	isAuthenticated(conn: WSConnection): boolean {
		const id = this.resolveId(conn);
		if (!id) return false;
		return this.connectionState.get(id)?.authenticated ?? false;
	}

	/**
	 * Whether the connection is the user's own browser on this machine — the
	 * only kind No Login applies to (see backend/auth/access.ts). Decided from
	 * the upgrade request, which does not change for the socket's lifetime.
	 */
	isLocal(conn: WSConnection): boolean {
		const id = this.ensureRegistered(conn);
		const state = this.connectionState.get(id);
		if (!state) return false;
		if (state.local === null) state.local = accessFromConnection(conn).local;
		return state.local;
	}

	/**
	 * Get remote IP address of a connection as a stable rate-limit key.
	 * Falls back to 'unknown' so callers always have a non-null bucket key.
	 * For audit trails (which should record null, not a sentinel), use
	 * `clientIpFromConnection` directly.
	 */
	getRemoteAddress(conn: WSConnection): string {
		return clientIpFromConnection(conn) ?? 'unknown';
	}

	/**
	 * End what a connection was signed in for: its identity, every room it is
	 * in, and whatever it had running. Dropping only the `authenticated` flag
	 * refuses its requests but leaves it listening — terminal output, chats and
	 * file changes kept reaching a device that was signed out.
	 */
	private signOut(id: string, state: ConnectionState): void {
		state.authenticated = false;
		state.sessionTokenHash = null;
		const cleanups = [...state.cleanups];
		state.cleanups.clear();
		for (const cleanup of cleanups) {
			try {
				cleanup();
			} catch (err) {
				debug.warn('websocket', `Cleanup error for connection ${id}:`, err);
			}
		}
		const leave = (rooms: Map<string, Map<string, WSConnection>>, key: string | null) => {
			const room = key ? rooms.get(key) : undefined;
			if (!key || !room) return;
			room.delete(id);
			if (room.size === 0) rooms.delete(key);
		};
		leave(this.projectRooms, state.projectId);
		leave(this.userConnections, state.userId);
		for (const chatSessionId of state.chatSessionIds) leave(this.chatSessionRooms, chatSessionId);
		state.chatSessionIds.clear();
		state.projectId = null;
		state.worktreeId = null;
		state.userId = null;
		this.metrics.activeProjects = this.projectRooms.size;
		this.metrics.activeUsers = this.userConnections.size;
	}

	/**
	 * Clear authentication state for a connection (logout).
	 */
	clearAuth(conn: WSConnection): void {
		const id = this.resolveId(conn);
		if (!id) return;
		const state = this.connectionState.get(id);
		if (state) this.signOut(id, state);
		debug.log('websocket', `Connection ${id} auth cleared`);
	}

	/**
	 * Clear authentication state for ALL active connections.
	 * Used when switching auth mode to 'required' — invalidates every
	 * connection's in-memory auth so the auth gate blocks subsequent messages.
	 * Returns the number of connections that were cleared.
	 */
	clearAllAuth(): number {
		let cleared = 0;
		for (const [id, state] of this.connectionState) {
			if (this.virtualIds.has(id)) continue;
			if (state.authenticated) cleared++;
			this.signOut(id, state);
		}
		if (cleared > 0) {
			debug.log('websocket', `Cleared auth on ${cleared} active connection(s)`);
		}
		return cleared;
	}

	/**
	 * Get the session token hash bound to a connection, or null.
	 */
	getSessionTokenHash(conn: WSConnection): string | null {
		const id = this.resolveId(conn);
		if (!id) return null;
		return this.connectionState.get(id)?.sessionTokenHash ?? null;
	}

	/**
	 * All session token hashes that currently have at least one authenticated,
	 * live connection. Backs the Remote Access "active connections" count so it
	 * reflects devices that are genuinely online right now, not merely sessions
	 * that still exist in the DB.
	 */
	getOnlineSessionHashes(): Set<string> {
		const hashes = new Set<string>();
		for (const state of this.connectionState.values()) {
			if (state.authenticated && state.sessionTokenHash) {
				hashes.add(state.sessionTokenHash);
			}
		}
		return hashes;
	}

	/**
	 * Broadcast that the set of online devices changed (a device connected or
	 * disconnected) so every client's Remote Access count and device list can
	 * refresh live. Best-effort — never throws into connection lifecycle code.
	 */
	private notifyPresenceChanged(): void {
		try {
			this.emit.global('remote-access:changed', { kind: 'presence' });
		} catch {
			// Emitting must never break connect/disconnect handling.
		}
	}

	/**
	 * Throttle helper for the auth gate's DB session re-validation: returns true
	 * at most once per `intervalMs` per connection (and records the check time).
	 */
	dueForSessionCheck(conn: WSConnection, intervalMs: number): boolean {
		const id = this.resolveId(conn);
		if (!id) return false;
		const state = this.connectionState.get(id);
		if (!state) return false;
		const now = Date.now();
		if (now - state.lastSessionCheck >= intervalMs) {
			state.lastSessionCheck = now;
			return true;
		}
		return false;
	}

	/**
	 * Send a single event to one connection (used for targeted force-logout).
	 */
	private sendEventToConnection(conn: WSConnection, action: string, payload: unknown): void {
		try {
			this.sendToConnection(conn, JSON.stringify({ action, payload }));
		} catch {
			// Connection may already be closing.
		}
	}

	/**
	 * Invalidate a single connection immediately: clear its in-memory auth, push a
	 * force-logout so the client resets to the login screen, and close the socket
	 * shortly after so any in-flight streams (terminal output, etc.) stop. Used
	 * when the underlying session no longer exists.
	 */
	invalidateConnection(conn: WSConnection, reason: string): void {
		const id = this.resolveId(conn);
		if (!id) return;
		const state = this.connectionState.get(id);
		if (state) this.signOut(id, state);
		this.sendEventToConnection(conn, 'auth:force-logout-user', { reason });
		// Give the event a moment to flush, then drop the socket entirely.
		setTimeout(() => {
			try {
				(conn as unknown as { close?: () => void }).close?.();
			} catch {
				// Already closed.
			}
		}, 250);
		debug.log('websocket', `Connection ${id} invalidated: ${reason}`);
	}

	/**
	 * Invalidate every live connection bound to a given session token hash. Called
	 * when a session is revoked (e.g. "sign out this device") so the kicked device
	 * loses access instantly instead of at its next reconnect.
	 */
	invalidateSessionByHash(hash: string, reason: string): number {
		let count = 0;
		for (const [id, state] of this.connectionState) {
			if (state.sessionTokenHash === hash) {
				const conn = this.connections.get(id);
				if (conn) {
					this.invalidateConnection(conn, reason);
					count++;
				}
			}
		}
		if (count > 0) {
			debug.log('websocket', `Invalidated ${count} connection(s) for revoked session`);
		}
		return count;
	}

	/** The address this connection is turned away for, or null (backend/auth/ip-allowlist.ts). */
	blockedAddress(conn: WSConnection): string | null {
		if (this.isVirtual(conn)) return null;
		return blockedAddress({ local: this.isLocal(conn), clientIp: clientIpFromConnection(conn) });
	}

	/**
	 * Tell a device its address is not allowed. Unlike `invalidateConnection`
	 * the session stays: the device works again from an allowed address.
	 */
	notifyBlocked(conn: WSConnection, ip: string): void {
		this.sendEventToConnection(conn, 'auth:blocked', { ip });
	}

	/** Cut off every connection the list of allowed addresses leaves out. */
	dropBlockedConnections(): void {
		for (const conn of [...this.connections.values()]) {
			const ip = this.blockedAddress(conn);
			if (!ip) continue;
			this.clearAuth(conn);
			this.notifyBlocked(conn, ip);
			// Closing stops what is still streaming; the client's next socket is gated.
			setTimeout(() => {
				try {
					(conn as unknown as { close?: () => void }).close?.();
				} catch {
					// Already closed.
				}
			}, 250);
		}
	}

	/** Send a WebSocket ping to every live connection (the server heartbeat, backend/index.ts). */
	pingAll(): void {
		for (const conn of this.connections.values()) {
			if (conn.readyState !== 1) continue;
			try {
				(conn as unknown as { raw?: { ping?: () => void } }).raw?.ping?.();
			} catch {
				// Closing; the close handler cleans up.
			}
		}
	}

	/**
	 * Invalidate every live connection except those on `keepHash` — the device
	 * that just turned sign-in on stays signed in, every other one signs in again.
	 */
	invalidateAllExcept(keepHash: string | null, reason: string): number {
		let count = 0;
		for (const [id, state] of this.connectionState) {
			if (this.virtualIds.has(id) || (keepHash && state.sessionTokenHash === keepHash)) continue;
			const conn = this.connections.get(id);
			if (!conn) continue;
			this.invalidateConnection(conn, reason);
			count++;
		}
		return count;
	}

	/**
	 * Whether a connection can be written to at all.
	 *
	 * Deliberately not a backpressure gate. An earlier one dropped events while
	 * the socket's buffer held more than 1 MB — but it read `getBufferedAmount`
	 * off Elysia's wrapper, which does not have it, so it never fired. Making it
	 * fire would be worse than leaving it dead: events are a stream the client
	 * reassembles (stream deltas, file changes, terminal output), and a silently
	 * missing one is a wrong screen. What used to fill the buffer — one huge
	 * reply — is now chunked and drained instead (backend/utils/ws-wire.ts).
	 */
	private canSend(conn: WSConnection): boolean {
		return conn.readyState === 1;
	}

	/**
	 * Send a serialized event to a single connection.
	 */
	private sendToConnection(conn: WSConnection, message: string | ArrayBuffer): boolean {
		if (!this.canSend(conn)) {
			return false;
		}

		try {
			if (message instanceof ArrayBuffer) {
				sendBinary(conn, 'binary-event', message);
			} else {
				sendText(conn, actionOf(message), message);
			}
			return true;
		} catch (err) {
			const id = this.resolveId(conn) || 'unknown';
			debug.error('websocket', `Send error for ${id}:`, err);
			return false;
		}
	}

	/**
	 * Clean stale connections from a room Map.
	 * Returns number of stale connections removed.
	 */
	private cleanStaleFromRoom(room: Map<string, WSConnection>): number {
		const staleIds: string[] = [];
		for (const [wsId, wsConn] of room) {
			if (wsConn.readyState !== 1) {
				staleIds.push(wsId);
			}
		}
		for (const staleId of staleIds) {
			const staleConn = room.get(staleId);
			room.delete(staleId);
			if (staleConn) {
				this.unregister(staleConn);
			}
		}
		return staleIds.length;
	}

	/**
	 * Emit API - Clean interface for sending events
	 */
	emit = {
		/**
		 * Emit event to all connections in a project room
		 */
		project: <K extends keyof WSAPI['server']>(
			projectId: string,
			event: K,
			payload: WSAPI['server'][K]
		): void => {
			this.metrics.totalEmits++;

			const room = this.projectRooms.get(projectId);
			if (!room || room.size === 0) {
				// Expected/benign: e.g. a background terminal in a project the client
				// has switched away from keeps emitting output to an empty room.
				debug.log('websocket', `No connections in project room: ${projectId} for event: ${String(event)}`);
				return;
			}

			// Clean stale connections before sending
			const staleCount = this.cleanStaleFromRoom(room);
			if (staleCount > 0) {
				debug.log('websocket', `Cleaned ${staleCount} stale connections from project room ${projectId}`);
			}

			if (room.size === 0) {
				this.projectRooms.delete(projectId);
				return;
			}

			// Check if payload contains binary data - use binary encoding if so
			const eventStr = String(event);
			const hasBinary = isBinaryAction(eventStr, payload);
			const message = hasBinary
				? encodeBinaryMessage(eventStr, payload)
				: JSON.stringify({ action: event, payload });

			let sentCount = 0;

			for (const wsConn of room.values()) {
				if (this.sendToConnection(wsConn, message)) {
					sentCount++;
				}
			}

			debug.log('websocket', `Emitted ${eventStr}${hasBinary ? ' (binary)' : ''} to ${sentCount}/${room.size} connections in project ${projectId}`);
		},

		/**
		 * Emit to the connections of a project room that pass `include` — for a
		 * stream only some of the room is looking at (a panel's live detail).
		 */
		projectWhere: <K extends keyof WSAPI['server']>(
			projectId: string,
			include: (connectionId: string) => boolean,
			event: K,
			payload: WSAPI['server'][K]
		): void => {
			this.metrics.totalEmits++;
			const room = this.projectRooms.get(projectId);
			if (!room || room.size === 0) return;
			let message: string | null = null;
			for (const [connectionId, wsConn] of room) {
				if (!include(connectionId)) continue;
				message ??= JSON.stringify({ action: event, payload });
				this.sendToConnection(wsConn, message);
			}
		},

		/**
		 * Emit to one connection by its stable id — for a stream only the
		 * requester wants (search results), which other devices must not get.
		 * Returns false when the connection is gone or backpressured.
		 */
		connection: <K extends keyof WSAPI['server']>(
			connectionId: string,
			event: K,
			payload: WSAPI['server'][K]
		): boolean => {
			this.metrics.totalEmits++;
			return this.sendToConnectionId(connectionId, JSON.stringify({ action: event, payload }));
		},

		/**
		 * Emit event to all connections of a specific user
		 */
		user: <K extends keyof WSAPI['server']>(
			userId: string,
			event: K,
			payload: WSAPI['server'][K]
		): void => {
			this.metrics.totalEmits++;

			const userConns = this.userConnections.get(userId);
			if (!userConns || userConns.size === 0) {
				debug.warn('websocket', `No connections for user: ${userId} for event: ${String(event)}`);
				return;
			}

			// Clean stale connections
			const staleCount = this.cleanStaleFromRoom(userConns);
			if (staleCount > 0) {
				debug.log('websocket', `Cleaned ${staleCount} stale user connections for user ${userId}`);
			}

			if (userConns.size === 0) {
				this.userConnections.delete(userId);
				return;
			}

			// Check if payload contains binary data - use binary encoding if so
			const eventStr = String(event);
			const hasBinary = isBinaryAction(eventStr, payload);
			const message = hasBinary
				? encodeBinaryMessage(eventStr, payload)
				: JSON.stringify({ action: event, payload });

			let sentCount = 0;

			for (const wsConn of userConns.values()) {
				if (this.sendToConnection(wsConn, message)) {
					sentCount++;
				}
			}

			debug.log('websocket', `Emitted ${eventStr}${hasBinary ? ' (binary)' : ''} to ${sentCount}/${userConns.size} connections for user ${userId}`);
		},

		/**
		 * Emit event to every signed-in connection, whichever project it is
		 * viewing. Unlike emit.project() this reaches devices that switched to
		 * another project, so cross-project notifications (e.g. stream finished)
		 * still arrive.
		 */
		signedIn: <K extends keyof WSAPI['server']>(
			event: K,
			payload: WSAPI['server'][K]
		): void => {
			this.metrics.totalEmits++;

			const eventStr = String(event);
			const hasBinary = isBinaryAction(eventStr, payload);
			const message = hasBinary
				? encodeBinaryMessage(eventStr, payload)
				: JSON.stringify({ action: event, payload });

			let sentCount = 0;
			let totalConns = 0;

			for (const [userId, userConns] of this.userConnections) {
				this.cleanStaleFromRoom(userConns);
				if (userConns.size === 0) {
					this.userConnections.delete(userId);
					continue;
				}

				totalConns += userConns.size;
				for (const wsConn of userConns.values()) {
					if (this.sendToConnection(wsConn, message)) {
						sentCount++;
					}
				}
			}

			debug.log('websocket', `Emitted ${eventStr}${hasBinary ? ' (binary)' : ''} to ${sentCount}/${totalConns} signed-in connections`);
		},

		/**
		 * Emit event to all connections in a chat session room.
		 * Used for session-scoped chat events (message, partial, complete, etc.)
		 */
		chatSession: <K extends keyof WSAPI['server']>(
			chatSessionId: string,
			event: K,
			payload: WSAPI['server'][K]
		): void => {
			this.metrics.totalEmits++;

			const room = this.chatSessionRooms.get(chatSessionId);
			if (!room || room.size === 0) {
				debug.warn('websocket', `No connections in chat session room: ${chatSessionId} for event: ${String(event)}`);
				return;
			}

			// Clean stale connections before sending
			const staleCount = this.cleanStaleFromRoom(room);
			if (staleCount > 0) {
				debug.log('websocket', `Cleaned ${staleCount} stale connections from chat session room ${chatSessionId}`);
			}

			if (room.size === 0) {
				this.chatSessionRooms.delete(chatSessionId);
				return;
			}

			const eventStr = String(event);
			const hasBinary = isBinaryAction(eventStr, payload);
			const message = hasBinary
				? encodeBinaryMessage(eventStr, payload)
				: JSON.stringify({ action: event, payload });

			let sentCount = 0;

			for (const wsConn of room.values()) {
				if (this.sendToConnection(wsConn, message)) {
					sentCount++;
				}
			}

			debug.log('websocket', `Emitted ${eventStr}${hasBinary ? ' (binary)' : ''} to ${sentCount}/${room.size} connections in chat session ${chatSessionId.slice(0, 8)}`);
		},

		/**
		 * Emit event to every signed-in connection (broadcast). A socket that
		 * has not signed in gets nothing: anyone who can reach the server can
		 * open one, and these events name projects, tunnels and accounts.
		 */
		global: <K extends keyof WSAPI['server']>(
			event: K,
			payload: WSAPI['server'][K]
		): void => {
			this.metrics.totalEmits++;

			// Check if payload contains binary data - use binary encoding if so
			const eventStr = String(event);
			const hasBinary = isBinaryAction(eventStr, payload);
			const message = hasBinary
				? encodeBinaryMessage(eventStr, payload)
				: JSON.stringify({ action: event, payload });

			let sentCount = 0;

			for (const [id, wsConn] of this.connections) {
				if (!this.connectionState.get(id)?.authenticated) continue;
				if (this.sendToConnection(wsConn, message)) {
					sentCount++;
				}
			}

			debug.log('websocket', `Emitted ${eventStr}${hasBinary ? ' (binary)' : ''} to ${sentCount}/${this.connections.size} connections (global)`);
		}
	};

	/**
	 * Emit binary event to project room
	 */
	emitBinary = {
		/**
		 * Emit binary data to all connections in a project room
		 */
		project: <K extends keyof WSAPI['server']>(
			projectId: string,
			_event: K,
			binaryMessage: ArrayBuffer
		): void => {
			this.metrics.totalEmits++;

			const room = this.projectRooms.get(projectId);
			if (!room || room.size === 0) return;

			let sentCount = 0;
			for (const ws of room.values()) {
				if (this.sendToConnection(ws, binaryMessage)) {
					sentCount++;
				}
			}

			debug.log('websocket', `Emitted binary to ${sentCount}/${room.size} connections in project ${projectId}`);
		},

		/**
		 * Emit binary data to all connections of a specific user
		 */
		user: <K extends keyof WSAPI['server']>(
			userId: string,
			_event: K,
			binaryMessage: ArrayBuffer
		): void => {
			this.metrics.totalEmits++;

			const userConns = this.userConnections.get(userId);
			if (!userConns || userConns.size === 0) return;

			let sentCount = 0;
			for (const ws of userConns.values()) {
				if (this.sendToConnection(ws, binaryMessage)) {
					sentCount++;
				}
			}

			debug.log('websocket', `Emitted binary to ${sentCount}/${userConns.size} connections for user ${userId}`);
		},

		/**
		 * Emit binary data to all connections (broadcast)
		 */
		global: <K extends keyof WSAPI['server']>(
			_event: K,
			binaryMessage: ArrayBuffer
		): void => {
			this.metrics.totalEmits++;

			let sentCount = 0;
			for (const ws of this.connections.values()) {
				if (this.sendToConnection(ws, binaryMessage)) {
					sentCount++;
				}
			}

			debug.log('websocket', `Emitted binary to ${sentCount}/${this.connections.size} connections (global)`);
		}
	};

	/**
	 * Send a pre-serialized message to a single connection by its stable id.
	 * Resolves the CURRENT wrapper (Elysia recreates wrappers per handler call),
	 * so it is safe to hold a connection id in a long-lived closure and send later
	 * — e.g. an embedded PtyKit transport tunneling frames to one viewer. Applies
	 * the same backpressure guard as room emits. Returns false if the connection is
	 * gone or backpressured.
	 */
	sendToConnectionId(connId: string, message: string | ArrayBuffer): boolean {
		const conn = this.connections.get(connId);
		if (!conn) return false;
		return this.sendToConnection(conn, message);
	}

	/**
	 * Get all connections (optionally filtered by project)
	 */
	getConnections(projectId?: string): WSConnection[] {
		if (projectId) {
			const room = this.projectRooms.get(projectId);
			return room ? Array.from(room.values()) : [];
		}
		return Array.from(this.connections.values());
	}

	/**
	 * Get connection count (optionally filtered by project)
	 */
	getConnectionCount(projectId?: string): number {
		if (projectId) {
			return this.projectRooms.get(projectId)?.size || 0;
		}
		return this.connections.size;
	}

	/**
	 * Get all active project IDs
	 */
	getActiveProjects(): Set<string> {
		return new Set(this.projectRooms.keys());
	}

	/**
	 * Get all active user IDs
	 */
	getActiveUsers(): Set<string> {
		return new Set(this.userConnections.keys());
	}

	/**
	 * Get current metrics for monitoring
	 */
	getMetrics(): WSMetrics {
		return { ...this.metrics };
	}

	/**
	 * Get room sizes for debugging
	 */
	getRoomSizes(): { projects: Map<string, number>; users: Map<string, number> } {
		const projects = new Map<string, number>();
		const users = new Map<string, number>();

		for (const [id, room] of this.projectRooms) {
			projects.set(id, room.size);
		}

		for (const [id, conns] of this.userConnections) {
			users.set(id, conns.size);
		}

		return { projects, users };
	}
}

/**
 * Singleton instance
 * Import this in any backend file to emit events
 */
export const ws = new WSServer();
