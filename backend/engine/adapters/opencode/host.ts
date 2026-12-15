/**
 * The Open Code host.
 *
 * Open Code 2 runs INSIDE Clopen: `@opencode/sdk` assembles the whole Open Code
 * server in this process and serves its API in memory, with no listener and no
 * child process. One host serves every project and every chat.
 *
 * What that replaced — Open Code 1 ran as pooled `opencode serve` processes, one
 * per config signature, because each froze its config at boot; a settings change
 * meant spawning a new server, draining the old one, reaping orphans after a
 * crash and sweeping holders on a timer. Open Code 2 reloads its config file the
 * moment it changes, so all of that collapses into: keep `opencode.json` equal to
 * what the database says (./config.ts), and wait for the host to say it read it.
 *
 * ── Isolation ───────────────────────────────────────────────────────────────
 * Open Code keeps config, data, cache and state under the XDG dirs, read ONCE
 * when its modules load. They are pointed at Clopen's engine dir for exactly that
 * moment (`importIsolated`) and restored right after, so the user's own Open Code
 * installation is never read or written, and nothing else Clopen starts inherits
 * them. What the agent runs is isolated separately: every shell command gets
 * Clopen's clean spawn environment (the plugin below), never this process's own.
 *
 * ── Layout ──────────────────────────────────────────────────────────────────
 *   <engine home>/opencode/        config dir — opencode.json, AGENTS.md, agent/, command/
 *   <engine home>/v2/              data, cache and state (logs, shell output, models.dev cache)
 *   <engine home>/v2/opencode/opencode.db   every session
 */

import { join } from 'node:path';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import type { OpenCode, OpenCodeEvent } from '@opencode/sdk';
import type { Plugin } from '@opencode/plugin';
import type { ProjectExtras } from './config';
import { loadEngineSdk } from '$backend/engine/sdk-loader';
import { getEngineUserConfigDir } from '$backend/utils/paths';
import { getCleanSpawnEnv } from '$backend/utils/env';
import { debug } from '$shared/utils/logger';

export type OpenCodeHost = OpenCode.Interface;
export type HostEvent = OpenCodeEvent;

/** How long a config write gets to be picked up before a turn goes ahead anyway. */
const CONFIG_APPLY_TIMEOUT_MS = 5_000;
/** How long after a reload the rebuilt catalog gets to be announced. */
const CATALOG_RELOAD_GRACE_MS = 1_500;
/** How long the host gets to close before shutdown moves on. */
const CLOSE_TIMEOUT_MS = 5_000;

const engineHome = () => getEngineUserConfigDir('opencode');
export const openCodeConfigDir = () => join(engineHome(), 'opencode');
export const openCodeDataRoot = () => join(engineHome(), 'v2');
export const openCodeDatabasePath = () => join(openCodeDataRoot(), 'opencode', 'opencode.db');
const configFilePath = () => join(openCodeConfigDir(), 'opencode.json');

/**
 * The location model listing and one-shot generation run in. The catalog is the
 * same everywhere — Clopen configures providers globally — so any directory
 * works; an empty one of our own keeps project config out of it.
 */
export function modelLocation(): { directory: string } {
	return { directory: join(openCodeDataRoot(), 'workspace') };
}

let host: OpenCodeHost | null = null;
let creating: Promise<OpenCodeHost> | null = null;
/** The config content the host was last given, so an unchanged sync writes nothing. */
let writtenConfig: string | null = null;
let syncChain: Promise<void> = Promise.resolve();
/** Directories the host has booted a location for — the ones a config change must reach. */
const bootedLocations = new Set<string>();
/** Repository contributions of the projects the host has served, keyed by project path. */
const projectExtras = new Map<string, ProjectExtras>();

// ============================================================================
// Creation
// ============================================================================

/**
 * Load the SDK with Open Code's XDG dirs pointed at Clopen's engine dir.
 *
 * Open Code resolves them when its modules are evaluated, so they only need to
 * hold during the import. Anything that reads the environment while the import
 * is in flight would see them; that window is one import long, once per process.
 */
async function importIsolated(): Promise<typeof import('@opencode/sdk')> {
	const overrides: Record<string, string> = {
		XDG_CONFIG_HOME: engineHome(),
		XDG_DATA_HOME: openCodeDataRoot(),
		XDG_CACHE_HOME: openCodeDataRoot(),
		XDG_STATE_HOME: openCodeDataRoot()
	};
	const saved = Object.fromEntries(Object.keys(overrides).map(key => [key, process.env[key]]));
	Object.assign(process.env, overrides);
	try {
		return await loadEngineSdk<typeof import('@opencode/sdk')>('opencode', '@opencode/sdk');
	} finally {
		for (const [key, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
}

/**
 * A shell command's environment: Clopen's clean spawn environment plus whatever
 * the session set on top of it (the turn's git identity, the terminal markers).
 *
 * Open Code hands a command either the session's environment or, when the
 * session has none (a subagent's child session), this process's own. Neither
 * may reach the agent as is: this process carries Clopen's server variables, and
 * a `bun test` the agent ran with them opened the real Clopen database instead of
 * the test one. Entries equal to this process's own are therefore dropped and the
 * clean environment supplies what they should have been.
 */
function shellEnvironment(env: Record<string, string | undefined>): Record<string, string> {
	const clean = getCleanSpawnEnv();
	for (const [key, value] of Object.entries(env)) {
		if (value !== undefined && process.env[key] !== value) clean[key] = value;
	}
	return clean;
}

function clopenPlugin(): Plugin.Plugin {
	return {
		id: 'clopen',
		async setup(context) {
			await context.shell.hook('create.before', invocation => {
				invocation.env = shellEnvironment(invocation.env);
			});
		}
	};
}

async function createHost(): Promise<OpenCodeHost> {
	const { migrateLegacyData, sweepLegacyServers } = await import('./legacy');
	await sweepLegacyServers();
	await migrateLegacyData(openCodeDatabasePath());
	await mkdir(modelLocation().directory, { recursive: true });
	await writeConfig();

	const sdk = await importIsolated();
	const created = await sdk.OpenCode.create({
		app: { name: 'clopen' },
		database: { path: openCodeDatabasePath() },
		config: { directory: openCodeConfigDir(), claude: false },
		instructions: { claude: false },
		plugins: [clopenPlugin()],
		log: {
			level: 'warn',
			emit: entry => debug.warn('engine', `Open Code: ${entry.message}`, entry.attributes ?? '')
		}
	});
	debug.log('engine', `Open Code host ready (data: ${openCodeDataRoot()})`);
	return created;
}

/** The host, created on first use. Concurrency-safe. */
export async function ensureHost(): Promise<OpenCodeHost> {
	if (host) return host;
	if (!creating) {
		creating = createHost()
			.then(created => {
				host = created;
				return created;
			})
			.finally(() => {
				creating = null;
			});
	}
	return creating;
}

/** The host when it is already up — for callers that must not start it. */
export function currentHost(): OpenCodeHost | null {
	return host;
}

/** Shut the host down. Every session it was running stops with it. */
export async function disposeOpenCodeHost(): Promise<void> {
	const closing = host ?? (creating ? await creating.catch(() => null) : null);
	host = null;
	writtenConfig = null;
	bootedLocations.clear();
	if (!closing) return;
	await Promise.race([
		closing.close().catch(error => debug.warn('engine', 'Open Code host did not close cleanly', error)),
		new Promise<void>(resolve => setTimeout(resolve, CLOSE_TIMEOUT_MS))
	]);
	debug.log('engine', 'Open Code host closed');
}

// ============================================================================
// Events
// ============================================================================

/**
 * The host's event stream, already connected.
 *
 * Subscribing is lazy — the subscription starts on the first read — so a caller
 * that subscribed and then acted could miss what its own action caused. Every
 * subscriber is greeted with `server.connected` (the client shares one stream
 * and replays the greeting to each), so reading up to it before handing the
 * stream over means everything after it is seen.
 */
export async function openEventStream(signal: AbortSignal): Promise<AsyncIterable<HostEvent>> {
	const live = await ensureHost();
	const iterator = live.events.subscribe({ signal })[Symbol.asyncIterator]();
	const first = await iterator.next();
	let pending: IteratorResult<HostEvent> | null = first.done || first.value.type === 'server.connected' ? null : first;
	return {
		[Symbol.asyncIterator]: () => ({
			next: () => {
				if (pending) {
					const held = pending;
					pending = null;
					return Promise.resolve(held);
				}
				return iterator.next();
			},
			return: (value?: unknown) => iterator.return?.(value) ?? Promise.resolve({ done: true as const, value: undefined })
		})
	};
}

/**
 * Wait for an event matching `predicate`, up to `timeoutMs`. `ready` runs once
 * the stream is connected and settles the wait early when it returns true —
 * which closes the gap between checking a condition and starting to listen for
 * it. Resolves true when the event (or `ready`) arrived, false on timeout.
 */
export async function waitForHostEvent(
	predicate: (event: HostEvent) => boolean,
	timeoutMs: number,
	ready?: () => Promise<boolean>
): Promise<boolean> {
	if (timeoutMs <= 0) return false;
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		const events = await openEventStream(controller.signal);
		if (ready && await ready()) return true;
		for await (const event of events) {
			if (predicate(event)) return true;
		}
		return false;
	} catch {
		return false;
	} finally {
		clearTimeout(timer);
		controller.abort();
	}
}

// ============================================================================
// Config
// ============================================================================

async function buildConfigContent(): Promise<string> {
	const { buildHostConfig } = await import('./config');
	return JSON.stringify(await buildHostConfig(projectExtras.values()), null, '\t');
}

async function writeConfig(): Promise<boolean> {
	const content = await buildConfigContent();
	if (content === writtenConfig) return false;
	await mkdir(openCodeConfigDir(), { recursive: true });
	await writeFile(configFilePath(), content, { mode: 0o600 });
	// The file carries provider keys; `mode` only applies when it is created.
	await chmod(configFilePath(), 0o600).catch(() => {});
	writtenConfig = content;
	return true;
}

/**
 * Wait, on an already-connected stream, until every location in `targets` has
 * reloaded: `config.updated`, then the catalog rebuilt from it (`model.updated`).
 * Not every change touches the catalog, so `model.updated` gets a short grace
 * after the reload rather than the whole timeout.
 */
async function awaitReload(events: AsyncIterable<HostEvent>, targets: Set<string>): Promise<void> {
	const reloaded = new Set<string>();
	const iterator = events[Symbol.asyncIterator]();
	let graceUntil = Infinity;
	while (targets.size > 0) {
		const wait = graceUntil === Infinity ? null : Math.max(0, graceUntil - Date.now());
		const next = await (wait === null
			? iterator.next()
			: Promise.race([iterator.next(), new Promise<null>(resolve => setTimeout(() => resolve(null), wait))]));
		if (next === null || next.done) return;
		const event = next.value;
		const directory = 'location' in event ? event.location?.directory : undefined;
		if (!directory || !targets.has(directory)) continue;
		if (event.type === 'location.shutdown') {
			bootedLocations.delete(directory);
			targets.delete(directory);
		} else if (event.type === 'config.updated') {
			reloaded.add(directory);
			graceUntil = Date.now() + CATALOG_RELOAD_GRACE_MS;
		} else if (event.type === 'model.updated' && reloaded.has(directory)) {
			targets.delete(directory);
		}
	}
}

async function applyConfig(): Promise<void> {
	const targets = new Set(bootedLocations);
	if (!host || targets.size === 0) {
		// Nothing running reads it yet: a location reads the file when it boots.
		await writeConfig();
		return;
	}
	// Listen before writing, so the host's acknowledgement cannot slip past.
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), CONFIG_APPLY_TIMEOUT_MS);
	try {
		const events = await openEventStream(controller.signal);
		if (!(await writeConfig())) return;
		await awaitReload(events, targets);
		if (controller.signal.aborted) {
			debug.warn('engine', 'Open Code did not confirm the new config in time; continuing');
		}
	} catch (error) {
		if (!controller.signal.aborted) throw error;
	} finally {
		clearTimeout(timer);
		controller.abort();
	}
}

/**
 * Bring `opencode.json` up to date with the database, and return once every
 * location the host runs has reloaded it — so a turn starts under the config it
 * was started with, and a model list asked for right after a provider was added
 * already includes it.
 *
 * Serialized: a caller arriving while an earlier write is still being reloaded
 * waits for that reload too, even when its own content is unchanged — that is
 * what lets the model list refetched on `engine:config-changed` see the change
 * the hot-reload has just written.
 */
export function syncHostConfig(): Promise<void> {
	const run = syncChain.then(() => applyConfig());
	syncChain = run.catch(error => debug.warn('engine', 'Open Code config sync failed', error));
	return run;
}

/**
 * Record what a project's repository contributes (its `.agents` subagents and
 * approved MCP servers). The host config carries the union; sessions of other
 * projects are denied them.
 */
export function setProjectExtras(projectPath: string, extras: ProjectExtras): void {
	projectExtras.set(projectPath, extras);
}

/** Every project contribution the config currently carries. */
export function allProjectExtras(): ReadonlyMap<string, ProjectExtras> {
	return projectExtras;
}

/** Note a directory the host now runs a location for. */
export function markLocationBooted(directory: string): void {
	bootedLocations.add(directory);
}
