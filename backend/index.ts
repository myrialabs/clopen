#!/usr/bin/env bun

// Runtime guard — Bun only, reject Node.js and Deno
if (typeof globalThis.Bun === 'undefined') {
	console.error('\x1b[31mError: Clopen requires Bun runtime.\x1b[0m');
	console.error('Node.js and Deno are not supported.');
	console.error('Install Bun: https://bun.sh');
	process.exit(1);
}

// Note: the node:v8 isBuildingSnapshot shim (backend/utils/bun-compat.ts) is
// applied via Bun `preload` (bunfig.toml + --preload in bin/clopen.ts), NOT a
// plain import here — Bun does not guarantee side-effect import order ahead of
// the transitive mongodb/bson CJS import, so an import would run too late.

// MUST be first import — cleans process.env before any other module reads it.
import { SERVER_ENV } from './utils/env';

// Git's credential/askpass helpers re-invoke Clopen through whatever entry point
// is running, which is `Bun.main` — and that is this file under `bun --watch
// backend/index.ts`, and `scripts/start.ts` (which imports this one) under `bun
// run start`. `bin/clopen.ts` has the same guard for a global install. All three
// need it: without one, git would spawn an entry that does not know the
// subcommand, and an HTTPS push would fail asking for a password nobody typed.
//
// Placed here, above every side-effecting import, so a helper invocation exits
// before anything opens a port or starts a watcher.
import { runGitHelper } from './git/identity/cli';

{
	const helperExit = await runGitHelper(process.argv.slice(2));
	if (helperExit !== null) process.exit(helperExit);
}

import { Elysia } from 'elysia';
import { FATAL_EXIT_CODE, RESTART_EXIT_CODE } from '$shared/utils/supervisor-protocol';
import { RELAUNCH_EXIT_CODE, RELOAD_EXIT_CODE } from '$shared/utils/launcher-protocol';
import { clearRuntimeInfo, findRunningServer, updateRuntimeInfo, writeRuntimeInfo } from '$shared/utils/runtime-info';
import { detectInstallMethod } from './update/install-method';
import { runningAsService } from './deploy/service';
import { LAUNCHER_FINGERPRINT_ENV } from '$shared/utils/launcher-fingerprint';
import { launcherPid, restartOwner, supervisorPid, watchSupervisor } from '$shared/utils/supervised-child';
import { onRestartRequested } from './update/restart';
import { applyStagedDatabaseSnapshot, restorePreviousDatabaseFiles, stagedDatabaseSource } from './system/database-snapshots';
import { isUpdating, startUpdate, startUpdateWatch } from './update/run';
import { installedOverRunning } from './update/versions';
import { updatePageResponse, updatePageUrl, updateStatusResponse } from './update/page';
import { clearRestartIntent } from '$shared/utils/restart-intent';
import { collectDescendants, signalAll } from '$shared/utils/process-tree';
import { ptyKitManager } from './terminal/ptykit';
import { streamManager } from './chat/stream-manager';
import { tunnelKit, CLOPEN_INSTANCE, detachedTunnelPids, isClopenTunnel } from './tunnel/tunnel-config';
import { watchClopenTunnel } from './tunnel/link-watch';
import { corsMiddleware } from './middleware/cors';
import { errorHandlerMiddleware } from './middleware/error-handler';
import { loggerMiddleware } from './middleware/logger';
import { securityMiddleware } from './middleware/security';

// Database initialization
import { initializeDatabase, closeDatabase } from './database';
import { bootstrapAfterDbInit } from './bootstrap';
import { sshAgent } from './ssh-keys/agent';
import { installDetach } from './agent-processes/launcher';
import { agentProcesses } from './agent-processes/manager';
import { refreshModelPricesIfStale } from './usage/pricing';
import { startUsageBackfill } from './usage/backfill';
import { usageService } from './usage/service';
import { onEngineConfigChanged, startEngineConfigWatcher } from './engine/config-revision';
import { startEngineHotReload } from './engine/hot-reload';
import { pruneStaleChromeBuilds } from './engine/install-recipes';
import { disposeAllEngines } from './engine';
import { connectionManager } from './db-client/connection-manager';
import { sshClientPool } from './ssh/client-pool';
import { sshForwardManager } from './ssh/forwards';
import { refreshProcessPath } from './utils/path-enrich';
import { installProcessWarningFilter } from './utils/process-warnings';
import { debug } from '$shared/utils/logger';
import { networkInterfaces } from 'os';
import { resolve } from 'node:path';
import { readFileSync, statSync } from 'node:fs';

// Import WebSocket router
import { wsRouter } from './ws';

// HTTP upload route — bypasses the Vite WS proxy, which corrupts sustained
// binary transfers with `write EPIPE`. See backend/http/files-upload.ts.
import { filesUploadRoute } from './http/files-upload';
import { chatAttachmentsRoute } from './http/chat-attachments';
import { filesDownloadRoute } from './http/files-download';
import { filesSharedRoute } from './http/files-shared';

// HTTP routes for custom notification sounds (upload / serve / delete).
import { audioRoute } from './http/audio';
import { databaseTransferRoute } from './http/database-transfer';

// HTTP routes for Web Push subscriptions + test (mobile background notifications).
import { pushRoute } from './http/push';

// HTTP routes for SFTP transfer — same reason as the file upload route above.
import { sshSftpRoute } from './http/ssh-sftp';
import { notesImagesRoute } from './http/notes-images';
import { integrationHooksRoute } from './http/integration-hooks';

// Import browser preview manager for graceful shutdown
import { browserPreviewServiceManager } from './preview';

// MCP remote server for OpenCode custom tools
import { handleMcpRequest, handleExternalMcpRequest, handleProjectMcpRequest, closeMcpServer, completeAuthorization } from './mcp';
import { completeBrowserFlow, failBrowserFlow } from './git-hosting';

// Auth middleware
import { checkRouteAccess, PUBLIC_ROUTES } from './auth/permissions';
import { getAuthMode } from './settings/system-settings';
import { authQueries } from './database/queries';
import { authRateLimiter } from './auth';
import { touchSession } from './auth/auth-service';
import { startupNotices, startRequestedTunnel, tunnelRequested } from './auth/recovery';
import { resolvePublicOrigin } from './tunnel/public-origin';
import { sessionCleanupScheduler } from './auth/session-cleanup';
import { portMonitor } from './ports/monitor';
import { containerMonitor } from './containers/monitor';
import { stopAllLogStreams as stopAllContainerLogStreams } from './containers/logs';
import { stopAllBuildLogStreams } from './deployments/log-streams';
import { startChatApps, stopChatApps } from './chat-apps';
import { registerControlRouter } from './control';
import { uploadTempCleanup } from './http/upload-temp-cleanup';
import { ws as wsServer } from './utils/ws';
import { messageRateLimiter } from './ws/message-rate-limiter';
import { flushEpisodicIngest, stopExtractionRunner } from './memory/extract';
import { stopMemoryMaintenance } from './memory/maintenance';
import { startStorageMaintenance, stopStorageMaintenance } from './storage/policy';
import { WS_SERVER_OPTIONS } from './utils/ws-wire';
import { serveIndexHtml, serveStaticFile } from './http/static-assets';
import { resolvePreviewPackFile } from './preview-pack';
import { noteDirectRequest } from './http/bearer-auth';
import { blockedAddress, isOpenPath } from './auth/ip-allowlist';
import { clientIpFromRequest, isDirectLoopbackRequest } from './utils/client-ip';
import { closePlatformPort, openPlatformPort } from './deploy/platform-port';

/** How often (ms) the auth gate re-confirms a connection's session against the DB. */
const SESSION_REVALIDATE_MS = 15_000;

// Register auth gate on WebSocket router — blocks unauthenticated access
wsRouter.setAuthMiddleware(async (conn, action) => {
	// Not an allowed address: only auth:status answers, so the page can say why.
	const blockedIp = action === 'auth:status' ? null : wsServer.blockedAddress(conn);
	if (blockedIp) {
		wsServer.notifyBlocked(conn, blockedIp);
		return { allowed: false, error: `Clopen does not open from this address (${blockedIp})` };
	}

	const isAuth = wsServer.isAuthenticated(conn);
	const result = checkRouteAccess(action, { authenticated: isAuth, local: wsServer.isLocal(conn), virtual: wsServer.isVirtual(conn) });
	if (!result.allowed) return result;

	// Defense-in-depth: an authenticated connection trusts the in-memory auth set
	// at login. If its session was revoked/expired/deleted afterwards (sign-out
	// from another device, expiry), the live socket would otherwise
	// keep full access until it reconnects. Periodically re-confirm the session
	// still exists in the DB and kick the connection the moment it doesn't.
	// A virtual connection has no session token: its identity is vouched for by
	// whoever opened it (a paired chat app), per call, so there is nothing to revalidate.
	if (isAuth && getAuthMode() === 'required' && !PUBLIC_ROUTES.has(action) && !wsServer.isVirtual(conn)) {
		if (wsServer.dueForSessionCheck(conn, SESSION_REVALIDATE_MS)) {
			const hash = wsServer.getSessionTokenHash(conn);
			const session = hash ? authQueries.getSessionByTokenHash(hash) : null;
			if (!session || new Date(session.expires_at) < new Date()) {
				wsServer.invalidateConnection(conn, 'Your session has ended');
				return { allowed: false, error: 'Session ended' };
			}
			// A device in use stays signed in: renew its session as it ages.
			touchSession(session);
		}
	}

	return result;
});

// The control catalog runs routes in-process through this router, so remote
// control (chat apps, later MCP) obeys the same auth gate as the web UI.
registerControlRouter(wsRouter);

// Register message rate limiter on WebSocket router — prevents DoS via message spam
wsRouter.setRateLimiter((conn, action, isRequest) => {
	return messageRateLimiter.checkRateLimit(conn, action, isRequest);
});

/**
 * Clopen - Elysia Backend Server
 *
 * Development: Vite serves the page on CLOPEN_PORT (9151) and proxies /api and /ws to Elysia 10 ports up
 * Production: Elysia runs on port 9141, serves static files from dist/ + API + WebSocket
 */

function getLocalIps(): string[] {
	const ips: string[] = [];
	for (const ifaces of Object.values(networkInterfaces())) {
		for (const iface of ifaces ?? []) {
			if (iface.family === 'IPv4' && !iface.internal) ips.push(iface.address);
		}
	}
	return ips;
}

const isDevelopment = SERVER_ENV.isDevelopment;
const PORT = SERVER_ENV.PORT;
const HOST = SERVER_ENV.HOST;

// Bun refuses request bodies over 128 MB unless told otherwise. Uploads (files
// and chat attachments) stream to disk and are bounded by the disk-space guard
// (backend/files/disk-space.ts), so the body size is not capped here.
const SERVE_OPTIONS = { maxRequestBodySize: Number.MAX_SAFE_INTEGER };

// Create Elysia app
// Socket options must be given at the app level: Elysia only passes the
// server-wide `websocket` config to Bun.serve and silently ignores the same
// keys on a `.ws()` route (see WS_SERVER_OPTIONS).
const app = new Elysia({ websocket: WS_SERVER_OPTIONS })
	// Whether each request comes straight from this machine — what No Login
	// allows on the HTTP routes (backend/http/bearer-auth.ts).
	.onRequest(({ request, server }) => {
		const direct = isDirectLoopbackRequest(request, server);
		noteDirectRequest(request, direct);
		// The list of allowed addresses, for everything that is not the page itself.
		if (!isOpenPath(new URL(request.url).pathname)) {
			const ip = blockedAddress({ local: direct, clientIp: clientIpFromRequest(request, server) });
			if (ip) return Response.json({ error: `Clopen does not open from this address (${ip})` }, { status: 403 });
		}
	})
	// Apply middleware
	.use(corsMiddleware)
	.use(securityMiddleware)
	.use(errorHandlerMiddleware)
	.use(loggerMiddleware)

	// API routes
	.get('/api/health', () => ({
		status: 'ok',
		timestamp: new Date().toISOString(),
		environment: SERVER_ENV.NODE_ENV,
		// Lets the health check of this server's own tunnels tell it apart
		// from anything else answering on the same address (tunnel-config.ts).
		instance: CLOPEN_INSTANCE
	}))

	// The page every tab shows while Clopen updates, and what it polls. Served
	// from memory (backend/update/page.ts): the files on disk are being replaced.
	.get('/api/update/page', () => updatePageResponse())
	.get('/api/update/status', ({ request }) => updateStatusResponse(request))

	// MCP remote server endpoint for OpenCode custom tools
	// Handles GET (SSE stream), POST (JSON-RPC), DELETE (session close)
	.all('/mcp', async ({ request, server }) => {
		// MCP tool calls can run far longer than Bun's default 10s idle timeout.
		// While a tool executes, the streaming response sends no bytes, so Bun
		// would close the idle connection and the call surfaces as MCP error
		// -32001 ("Request timed out"). Disable the idle timeout for this
		// long-lived endpoint only — every other route keeps the safe default.
		server?.timeout(request, 0);
		return handleMcpRequest(request);
	})

	// Per-server proxy for user-installed (external) MCP servers. Clopen connects
	// to the upstream third-party server and re-exposes its sanitized tools here,
	// so engines never connect to it directly — see backend/mcp/external/proxy.ts.
	// Same long-lived semantics as `/mcp`: disable Bun's idle timeout.
	.all('/mcp/ext/:slug', async ({ request, params, server }) => {
		server?.timeout(request, 0);
		return handleExternalMcpRequest(request, params.slug);
	})

	// Per-project proxy for servers a repository declares in `.agents/mcp.json`.
	// Only served while the file's current content has been approved — see
	// backend/mcp/external/project.ts.
	.all('/mcp/proj/:projectId/:name', async ({ request, params, server }) => {
		server?.timeout(request, 0);
		let name = params.name;
		try { name = decodeURIComponent(name); } catch { /* already decoded */ }
		return handleProjectMcpRequest(request, params.projectId, name);
	})

	// Stable OAuth redirect target for centralized MCP sign-in. The browser is
	// redirected here after the user consents; we exchange the code for tokens
	// (stored against the server) and show a self-closing confirmation page. The
	// Settings panel polls `mcp:status` to pick up the new connected state.
	.get('/api/mcp/oauth/callback', async ({ query }) => {
		const { code, state, error } = query as { code?: string; state?: string; error?: string };
		const page = (title: string, body: string) =>
			new Response(
				`<!doctype html><html><head><meta charset="utf-8"><title>${title}</title><style>body{font-family:system-ui,sans-serif;background:#0f172a;color:#e2e8f0;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0}div{text-align:center;max-width:28rem;padding:2rem}h1{font-size:1.1rem}p{color:#94a3b8;font-size:.9rem}</style></head><body><div><h1>${title}</h1><p>${body}</p><script>setTimeout(()=>window.close(),2500)</script></div></body></html>`,
				{ headers: { 'Content-Type': 'text/html' } }
			);
		if (error) return page('Sign-in failed', `The authorization server returned: ${error}. You can close this tab and try again.`);
		if (!code || !state) return page('Sign-in failed', 'Missing authorization code. You can close this tab and try again.');
		try {
			await completeAuthorization(state, code);
			return page('Connected', 'Sign-in complete. You can close this tab and return to Clopen.');
		} catch (err) {
			const message = err instanceof Error ? err.message : 'Unknown error';
			return page('Sign-in failed', `${message}. You can close this tab and try again.`);
		}
	})

	// Stable OAuth redirect target for a git hosting sign-in in the browser
	// (Gitea/Forgejo, self-managed GitLab). The connect dialog polls the flow,
	// so this page only has to say how it went.
	.get('/api/integrations/oauth/callback', async ({ query }) => {
		const { code, state, error } = query as { code?: string; state?: string; error?: string };
		const page = (title: string, body: string) =>
			new Response(
				`<!doctype html><html><head><meta charset="utf-8"><title>${title}</title><style>body{font-family:system-ui,sans-serif;background:#0f172a;color:#e2e8f0;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0}div{text-align:center;max-width:28rem;padding:2rem}h1{font-size:1.1rem}p{color:#94a3b8;font-size:.9rem}</style></head><body><div><h1>${title}</h1><p>${body}</p><script>setTimeout(()=>window.close(),2500)</script></div></body></html>`,
				{ headers: { 'Content-Type': 'text/html' } }
			);
		const escape = (value: string) => value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
		if (error) {
			if (state) failBrowserFlow(state, error);
			return page('Sign-in failed', `The server returned: ${escape(error)}. You can close this tab and try again.`);
		}
		if (!code || !state) return page('Sign-in failed', 'Missing authorization code. You can close this tab and try again.');
		try {
			await completeBrowserFlow(state, code);
			return page('Connected', 'Sign-in complete. You can close this tab and return to Clopen.');
		} catch (err) {
			const message = err instanceof Error ? err.message : 'Unknown error';
			return page('Sign-in failed', `${escape(message)}. You can close this tab and try again.`);
		}
	})

	// HTTP file transfer — mounted before the WS plugin so /api/files/* stays
	// on the HTTP path through the Vite dev proxy.
	.use(filesUploadRoute)
	.use(chatAttachmentsRoute)
	.use(filesDownloadRoute)
	.use(filesSharedRoute)

	// Per-user notification sound upload/serve/delete.
	.use(audioRoute)

	// Full Clopen database backup/import — streamed as one checked bundle.
	.use(databaseTransferRoute)

	// Web Push subscriptions + test (mobile background notifications).
	.use(pushRoute)

	// SSH file transfer (SFTP download/upload).
	.use(sshSftpRoute)

	// Notes images
	.use(notesImagesRoute)

	// Inbound third-party events. Unauthenticated by necessity — it verifies a
	// per-provider signature over the raw bytes instead of a session.
	.use(integrationHooksRoute)

	// Mount WebSocket router (all functionality now via WebSocket)
	.use(wsRouter.asPlugin('/ws'));

if (!isDevelopment) {
	// Production: serve static files manually instead of @elysiajs/static.
	// The static plugin tries to serve directories (like /) as files via Bun.file(),
	// which hangs on some devices/platforms. Using statSync to verify the path is
	// an actual file before serving avoids this issue.
	const distDir = resolve(process.cwd(), 'dist');
	const indexHtml = await Bun.file(resolve(distDir, 'index.html')).text();
	const indexEtag = `W/"${Bun.hash(indexHtml).toString(36)}"`;

	// Caching and compression are decided in backend/http/static-assets.ts.
	app.all('/*', async ({ path, request }) => {
		// Serve static files from dist/
		if (path !== '/' && !path.includes('..')) {
			const filePath = resolve(distDir, path.slice(1));
			if (filePath.startsWith(distDir)) {
				try {
					if (statSync(filePath).isFile()) {
						return serveStaticFile(request, path, filePath);
					}
				} catch {}
			}
			// The preview pack's chunks and assets, once installed, at the URLs the build gave them.
			const packFile = resolvePreviewPackFile(path);
			if (packFile) return serveStaticFile(request, path, packFile);
		}

		// While an update replaces the files, a page load (a refresh, a device
		// opening Clopen) gets the update page: the bundle index.html names is
		// being deleted under it.
		if (isUpdating()) {
			const url = new URL(request.url);
			return new Response(null, { status: 302, headers: { Location: updatePageUrl(url.pathname + url.search + url.hash), 'Cache-Control': 'no-store' } });
		}

		// SPA fallback: serve cached index.html — unless a version was installed
		// over this server and it awaits a restart. The bundle the cached copy
		// names was deleted by that install, so a page load would come up blank;
		// the new index.html on disk loads, and shows the restart banner.
		if (installedOverRunning()) {
			try {
				const html = await Bun.file(resolve(distDir, 'index.html')).text();
				return serveIndexHtml(request, html, `W/"${Bun.hash(html).toString(36)}"`);
			} catch {
				// Mid-install: the cached copy is all there is.
			}
		}
		return serveIndexHtml(request, indexHtml, indexEtag);
	});
}

// Start server with proper initialization sequence
async function startServer() {
	// Port resolution is handled by the caller:
	// - Development: scripts/dev.ts resolves ports and passes via CLOPEN_PORT env
	// - Production:  scripts/start.ts resolves port and passes via PORT env
	// - CLI:         bin/clopen.ts resolves port and passes via PORT env
	// This avoids double port-check race conditions (e.g. zombie processes on
	// Windows causing silent desync between Vite proxy and backend).

	// Enrich process.env.PATH with known install directories so Bun.which /
	// Bun.spawn / bun-pty discover CLI binaries regardless of how clopen was
	// launched (GUI, service, container, login shell). See path-enrich.ts.
	try {
		await refreshProcessPath();
	} catch (error) {
		debug.warn('path', '⚠️ Initial PATH enrichment failed:', error);
	}

	// One Clopen per data directory (scripts/start.ts checks the same for the
	// installed CLI; this covers `bun run dev` and anything else that starts the
	// server directly). Two would run every scheduler and chat bot twice and
	// write the same database.
	const running = await findRunningServer(SERVER_ENV.DATA_DIR);
	if (running) {
		console.error(`❌ Clopen is already running at ${running.localUrl} (pid ${running.pid}).`);
		console.error(`   Open that one, or stop it first. Data folder: ${SERVER_ENV.DATA_DIR}`);
		process.exit(FATAL_EXIT_CODE);
	}

	// Initialize database first before accepting connections.
	//
	// A failure here is fatal on purpose. Serving requests without a database
	// means every settings read fails, and callers that fall back to defaults
	// report a configured instance as unconfigured — an empty project list, an
	// unfinished setup wizard. Refusing to start is both louder and safer.
	try {
		let previousDatabaseBackup: string | null = null;
		const stagedSource = stagedDatabaseSource(SERVER_ENV.DATA_DIR);
		const shouldApplyStagedData = SERVER_ENV.NODE_ENV === 'development' || stagedSource === 'database-import' || stagedSource === 'backup-restore';
		if (stagedSource && shouldApplyStagedData) {
			if (process.env.CLOPEN_MASTER_KEY?.trim()) {
				debug.warn('database', 'Staged database data cannot apply while CLOPEN_MASTER_KEY is set.');
			} else {
				previousDatabaseBackup = applyStagedDatabaseSnapshot(SERVER_ENV.DATA_DIR);
				if (previousDatabaseBackup) debug.log('database', 'Applied staged database snapshot; backup saved:', previousDatabaseBackup);
			}
		}
		try {
			await initializeDatabase();
		} catch (error) {
			if (previousDatabaseBackup) {
				closeDatabase();
				restorePreviousDatabaseFiles(SERVER_ENV.DATA_DIR, previousDatabaseBackup);
				debug.warn('database', 'Staged database snapshot failed to initialize; restored previous database data.');
			}
			throw error;
		}
		debug.log('database', `✅ Database initialized successfully (data dir: ${SERVER_ENV.DATA_DIR})`);
		// Re-establish code-defined built-ins that live outside migrations/seeders
		// (internal MCP servers like Browser Automation + the default engine).
		// Shared with the clear-data handler so a DB wipe on the live process
		// restores them without a restart.
		bootstrapAfterDbInit();
		// `clopen-detach` for every engine, before any engine starts; then pick
		// up what an earlier run was keeping (backend/agent-processes).
		installDetach();
		void agentProcesses.restore();
		// SSH_AUTH_SOCK for terminals, engines and git: stored keys plus the
		// machine's own agent, forwarded.
		void sshAgent.start();
		// Before anything can launch Chrome, so the build being deleted is never
		// one that is running. Not in bootstrapAfterDbInit(): during "Clear All
		// Data" the live process may have a browser open.
		pruneStaleChromeBuilds();
		// Start expired session cleanup now that the database is ready
		sessionCleanupScheduler.start();
		uploadTempCleanup.start();
		// Watch for engine-affecting config edits and apply them on their own.
		// Long-lived, so it belongs here rather than in bootstrapAfterDbInit(),
		// which also runs on the live process during "Clear All Data".
		startEngineHotReload();
		startEngineConfigWatcher();
		// Signed in again, key replaced, account added or removed: re-read its
		// limits now instead of showing the old answer until the next poll.
		onEngineConfigChanged(() => usageService.syncAccounts());
		// Sidebar count for the port manager. Idle-cheap by construction: with no
		// terminal sessions running there are no session-born ports to count, so
		// the tick skips the scan entirely.
		portMonitor.start();
		// Sidebar count for the container manager: containers running on this
		// machine. Idle-cheap too — a machine with no runtime is remembered as
		// having none, so the tick costs a cached lookup and no command at all.
		containerMonitor.start();
		// Scheduled cleanup (Settings → Storage). Idle-gated: a tick with a chat
		// streaming, or before the interval has passed, returns immediately.
		startStorageMaintenance();
		// Token usage: prices for the ledger, and spend recovered from chats
		// saved before usage was tracked. Both run in the background.
		void refreshModelPricesIfStale();
		startUsageBackfill();
		// Tunnels the previous run left running — a restart from the UI or
		// after an update lets go of them instead of stopping them, and a
		// crash leaves them too. Adopted, a quick tunnel keeps its URL, so
		// devices that reach Clopen through it are back as soon as it is.
		await adoptTunnels();
	} catch (error) {
		console.error('❌ Database initialization failed — refusing to start:', error instanceof Error ? error.message : error);
		console.error(`   Data directory: ${SERVER_ENV.DATA_DIR}`);
		// Starting again would fail the same way: the supervisor stops here.
		process.exit(FATAL_EXIT_CODE);
	}

	// Start listening after database is ready
	const onListening = () => {
		// Back on the port a restart from the UI asked for; that restart is done.
		clearRestartIntent(SERVER_ENV.DATA_DIR, restartOwner());
		// What `clopen status`/`open`/`update`, the launcher and a second
		// instance read to find this one (shared/utils/runtime-info.ts).
		try {
			writeRuntimeInfo(SERVER_ENV.DATA_DIR, {
				pid: process.pid,
				supervisorPid: supervisorPid() || null,
				launcherPid: launcherPid() || null,
				port: PORT,
				host: HOST,
				version: RUNNING_VERSION,
				localUrl: `http://localhost:${SERVER_ENV.PUBLIC_PORT}`,
				publicUrl: null,
				tunnelRequested: tunnelRequested(),
				installMethod: detectInstallMethod(),
				launcherFingerprint: process.env[LAUNCHER_FINGERPRINT_ENV] || null,
				service: runningAsService(),
				selfUpdate: process.platform !== 'win32',
				startedAt: new Date().toISOString()
			});
		} catch (error) {
			debug.warn('server', 'Could not write server.json:', error);
		}
		startHeartbeat();
		if (isDevelopment) {
			console.log('🚀 Backend ready — waiting for frontend...');
		} else {
			console.log(`🚀 Clopen running at http://localhost:${PORT}`);
		}
		if (HOST === '0.0.0.0') {
			const ips = getLocalIps();
			for (const ip of ips) {
				console.log(`🌐 Network access: http://${ip}:${PORT}`);
			}
		}
		// In the image on Railway, Render…: the port the platform set leads here too.
		void openPlatformPort(PORT, HOST).then((lines) => { for (const line of lines) console.log(line); });
		// The setup code on a fresh install, or a recovery link when
		// CLOPEN_RECOVERY asks for one — the server's output is the one place
		// every way of running Clopen can show (backend/auth/recovery.ts).
		const publicPort = SERVER_ENV.PUBLIC_PORT;
		try {
			for (const line of startupNotices(publicPort)) console.log(line);
		} catch (error) {
			console.error('❌ Could not prepare the sign-in notice:', error);
		}
		// `clopen --tunnel` / CLOPEN_TUNNEL=1 — an https address right away.
		void startRequestedTunnel(publicPort, async () => {
			const origin = await resolvePublicOrigin();
			updateRuntimeInfo(SERVER_ENV.DATA_DIR, { publicUrl: origin.origin });
			return origin;
		}).then((lines) => { for (const line of lines) console.log(line); });
		// Chat apps open only once the server can answer: registering a
		// webhook makes the platform deliver to it right away, and a tunnel
		// started for it forwards to this port.
		void startChatApps();
		// Auto-update, and noticing a version installed over this one from outside.
		startUpdateWatch();
	};

	// "Every address" means IPv6 as well: `::` is dual-stack, `0.0.0.0` is
	// IPv4 only and leaves an IPv6-only server unreachable. A kernel without
	// IPv6 at all refuses `::`; there IPv4 is every address there is.
	if (HOST === '0.0.0.0') {
		try {
			app.listen({ ...SERVE_OPTIONS, port: PORT, hostname: '::' }, onListening);
		} catch (error) {
			debug.warn('server', 'IPv6 is not available here; listening on IPv4 only:', error);
			app.listen({ ...SERVE_OPTIONS, port: PORT, hostname: '0.0.0.0' }, onListening);
		}
	} else {
		// `localhost` resolves to [::1] alone on macOS and on many Linux
		// servers, where a proxy, a health check or a tunnel pointed at
		// 127.0.0.1 — the usual way to write it — then finds nothing. Browsers
		// opening http://localhost fall back to 127.0.0.1 at once.
		app.listen({ ...SERVE_OPTIONS, port: PORT, hostname: HOST === 'localhost' ? '127.0.0.1' : HOST }, onListening);
	}
}

async function adoptTunnels(): Promise<void> {
	try {
		const adopted = await tunnelKit.adoptAll();
		if (adopted.length > 0) debug.log('tunnel', `Adopted ${adopted.length} tunnel(s) from the previous run`);
		// Sign-in was turned off while Clopen was down: a tunnel to Clopen
		// itself would be a public address that never lets anyone in.
		if (getAuthMode() === 'none') {
			for (const tunnel of adopted.filter(isClopenTunnel)) await tunnelKit.stop(tunnel.id);
		}
	} catch (error) {
		debug.warn('tunnel', 'Could not adopt tunnels from the previous run:', error);
	}
	watchClopenTunnel();
}

/** The version these files are, read once (an update replaces them under a running server). */
const RUNNING_VERSION = (() => {
	try {
		return (JSON.parse(readFileSync(resolve(import.meta.dir, '..', 'package.json'), 'utf-8')) as { version?: string }).version ?? '0.0.0';
	} catch {
		return '0.0.0';
	}
})();

/**
 * A ping to every browser every 25 s. A reverse proxy closes a WebSocket
 * that carries nothing from the server for a while — nginx after 60 s,
 * Cloudflare after 100 s — so an idle tab kept dropping and reconnecting.
 * Ping frames are answered by the browser itself and cost nothing.
 */
const HEARTBEAT_MS = 25_000;
let heartbeat: ReturnType<typeof setInterval> | null = null;
function startHeartbeat(): void {
	heartbeat = setInterval(() => wsServer.pingAll(), HEARTBEAT_MS);
	heartbeat.unref?.();
}

// Supervised (bin/serve.ts, scripts/dev.ts): if the supervisor disappears
// without stopping us, stop anyway rather than keep the port unowned. Read
// before startServer spawns anything that would inherit the variable.
watchSupervisor(() => {
	debug.warn('server', 'Supervisor is gone — shutting down');
	void gracefulShutdown();
});

startServer().catch((error) => {
	console.error('❌ Failed to start server:', error);
	process.exit(1);
});

// Graceful shutdown - properly close server and database
let isShuttingDown = false;

/** How long shutting down may take before whatever is stuck is killed. */
const SHUTDOWN_TIMEOUT_MS = 12_000;

/** How long running chat turns get to stop and save what they have. */
const STREAM_CANCEL_TIMEOUT_MS = 6_000;

async function gracefulShutdown(exitCode = 0) {
	if (isShuttingDown) return;
	isShuttingDown = true;

	const restarting = exitCode === RESTART_EXIT_CODE || exitCode === RELOAD_EXIT_CODE || exitCode === RELAUNCH_EXIT_CODE;
	// Named before each step, so a shutdown that hangs says where.
	let stage = 'releasing the port';

	// The port is released first thing (app.stop below), so the rest takes the
	// time it actually needs. This only bounds a step that hangs: whatever this
	// process started is then killed with it — the preview's Chrome sits in a
	// process group of its own and would otherwise outlive us.
	//
	// A restart still exits with its own code. It used to exit 1 here, which
	// the supervisor took for a crash: a page of process listings in the
	// terminal, a restart counted against the crash limit, and on an update the
	// core — which only reloads on RELOAD_EXIT_CODE — left on the old version.
	// The tunnels a restart detached are spared, so devices that reach Clopen
	// through one are back as soon as it is.
	const forceExitTimer = setTimeout(() => {
		console.error(`⚠️  Shutdown took over ${SHUTDOWN_TIMEOUT_MS / 1000}s (stuck ${stage}) — stopping what is left.`);
		const spared = restarting ? new Set(detachedTunnelPids()) : new Set<number>();
		signalAll(collectDescendants(process.pid).filter((pid) => !spared.has(pid)), 'SIGKILL');
		process.exit(restarting ? exitCode : 1);
	}, SHUTDOWN_TIMEOUT_MS);

	console.log('\n🛑 Shutting down server...');
	try {
		// Stop accepting new connections first — release the port ASAP
		app.stop();
		void closePlatformPort();
		if (heartbeat) clearInterval(heartbeat);
		clearRuntimeInfo(SERVER_ENV.DATA_DIR);
		// Chat turns still running stop the way the Stop button stops them: the
		// reply so far is saved, marked interrupted, while the database is still
		// open. Done before the engines are disposed — killing an engine under a
		// live turn lost its unsaved text, and the turn's error path then wrote
		// to a database already closed. No new turn may start from here on.
		stage = 'stopping chat replies';
		streamManager.refuseNewStreams('Clopen is shutting down');
		await streamManager.cancelAllStreams(restarting ? 'server-restart' : 'server-shutdown', STREAM_CANCEL_TIMEOUT_MS);
		// Release DB Client pools up front so remote server sessions are freed
		// immediately on restart (dev `bun --watch`), before the slower engine
		// and browser teardown below — otherwise the old process keeps those
		// sockets open long enough to overlap the new process ("too many clients").
		stage = 'closing database connections';
		await connectionManager.closeAll();
		// Engines next, because they own CHILD PROCESSES and open databases.
		// Everything below is in-process cleanup that dies with us anyway, but an
		// engine CLI we fail to kill outlives the restart, and the OpenCode host
		// should checkpoint its database before the 5s force-exit above fires.
		stage = 'stopping engines';
		await disposeAllEngines();
		// Same reasoning for SSH: stop the forwards' listeners and close every
		// transport so their remote sessions and bound ports are released now.
		stage = 'closing SSH connections';
		await sshForwardManager.stopAll();
		sshClientPool.closeAll();
		sshAgent.stop();
		// Terminal tabs: each session's shell and everything started from it
		// (a dev server, a background job) ends with the server.
		stage = 'closing terminals';
		ptyKitManager.dispose();
		// Tunnels: on a restart they stay up for the next run to adopt — a
		// quick tunnel keeps its URL that way. On a real stop cloudflared drains
		// before it exits; wait for it so nothing is left serving this server's
		// public URL.
		stage = 'closing tunnels';
		if (restarting) tunnelKit.detachAll();
		else await tunnelKit.stopAll();
		// Dispose rate limiter timer
		authRateLimiter.dispose();
		// Dispose expired session cleanup timer
		sessionCleanupScheduler.dispose();
		// Dispose upload temp cleanup timer
		uploadTempCleanup.dispose();
		// Stop port polling and release any SSH leases it holds
		portMonitor.stop();
		// Same for the container list, and the log streams it may still be pumping
		stopAllContainerLogStreams();
		containerMonitor.stop();
		// Build-log follows are open HTTPS responses against a provider; nothing
		// closes them but us.
		stopAllBuildLogStreams();
		// Chat-app bots: abort long-polls and close ChatKit's state store
		// before the database (and the process) goes.
		stage = 'stopping chat apps';
		await stopChatApps();
		// Close MCP remote server (before engines, as they may still reference it)
		stage = 'closing the MCP server';
		await closeMcpServer();
		// Cleanup browser preview sessions
		stage = 'closing the preview browser';
		await browserPreviewServiceManager.cleanup();
		// Write out any memory extraction still in flight or held back by a live
		// stream. Bounded, because each entry is a model call with no timeout of its
		// own — and the queue is a table, so whatever is left is picked up on the next
		// start rather than lost. Skipped on a restart: the next start is seconds
		// away and picks the queue up itself, and a model call here is what most
		// often held a restart past the force-exit above.
		stopMemoryMaintenance();
		stopStorageMaintenance();
		stopExtractionRunner();
		if (!restarting) {
			stage = 'saving memories';
			await flushEpisodicIngest();
		}
		// Close database connection
		stage = 'closing the database';
		closeDatabase();
		debug.log('server', '✅ Graceful shutdown completed');
	} catch (error) {
		debug.error('server', '❌ Error during shutdown:', error);
	}
	clearTimeout(forceExitTimer);
	process.exit(exitCode);
}

// Wrapped: a signal handler is called with the signal's name, which must not
// become the exit code.
process.on('SIGINT', () => void gracefulShutdown());
process.on('SIGTERM', () => void gracefulShutdown());

// Restart from the UI (backend/update/restart.ts): the same clean shutdown,
// ending in the exit code that says what to start again.
onRestartRequested((exitCode) => void gracefulShutdown(exitCode));

// SIGUSR2: `clopen update` asks this server to update itself — the same run
// as Update in the UI: after the replying chats, install, restart, tabs
// included (backend/update/run.ts). An older `clopen update` sends it after
// installing; the run then finds the version on disk and only restarts.
// Not on Windows, which has no such signal; there the CLI installs and says
// to restart.
if (process.platform !== 'win32') {
	process.on('SIGUSR2', () => {
		console.log('⬆️  Update requested by `clopen update`');
		startUpdate({ kind: 'install' }).catch((error) => {
			console.error(`⚠️  Clopen can't update itself: ${error instanceof Error ? error.message : error}`);
		});
	});
}

// SIGHUP: the controlling terminal or SSH session closed. Started in a
// terminal, the server goes with it, like any program run there. Without one
// on stdout — supervised (the supervisor decides), `nohup`, a service — it
// keeps running. Without a handler Bun would exit abruptly instead.
const startedInTerminal = process.stdout.isTTY === true;
process.on('SIGHUP', () => {
	if (startedInTerminal) {
		void gracefulShutdown();
		return;
	}
	debug.log('server', 'Received SIGHUP — no terminal attached, server stays running');
});

// Safety net: prevent server crash from unhandled promise rejections.
// These can occur when third-party SDKs emit asynchronous errors that bypass
// the normal try/catch flow, e.g.:
//  - AI engine SDKs whose subprocess is killed during initialization
//  - CDP calls left in flight on a Preview target that closes mid-call (a
//    popup, a tab the user just closed), which reject with TargetCloseError
//    and would otherwise kill the whole server.
//
// IMPORTANT (Bun routing — verified on Bun 1.3.14): top-level unhandled
// rejections are suppressed by Node's process.on('unhandledRejection') but NOT
// by the Web API globalThis.addEventListener('unhandledrejection') +
// preventDefault() (the Web handler does not even fire for these). We register
// BOTH for cross-version safety; the shared reporter below dedups intent.
function reportUnhandledRejection(reason: unknown): void {
	try {
		const message = reason instanceof Error ? reason.message : String(reason);
		if (message.includes('Operation aborted') || message.includes('aborted')) {
			debug.warn('server', 'Suppressed expected SDK abort rejection:', message);
			return;
		}
		debug.error('server', 'Unhandled promise rejection (server still running):', reason);
	} catch {
		console.error('Unhandled promise rejection (server still running)');
	}
}

// Primary net on Bun 1.3.x — registering this handler prevents the default
// crash-on-unhandled-rejection behavior.
process.on('unhandledRejection', (reason) => {
	reportUnhandledRejection(reason);
});

// Belt-and-suspenders for Bun versions where only the Web API suppresses exit.
globalThis.addEventListener('unhandledrejection', (event: PromiseRejectionEvent) => {
	event.preventDefault();
	reportUnhandledRejection(event.reason);
});

// Owns every `process.emitWarning` line in the server log (see the module for
// why registering a listener means we must re-print what we keep).
installProcessWarningFilter();

process.on('uncaughtException', (error) => {
	try {
		debug.error('server', 'Uncaught exception (server still running):', error);
	} catch {
		console.error('Uncaught exception (server still running)');
	}
});
