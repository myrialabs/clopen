/**
 * Environment configuration for Claude Code engine.
 *
 * Builds an env dictionary to pass via SDK Options.env
 * instead of mutating process.env directly.
 * This avoids global state race conditions when multiple projects
 * stream concurrently.
 */

import { join } from 'path';
import { engineQueries } from '../../../database/queries';
import { claudeAccessToken } from './oauth';
import { debug } from '$shared/utils/logger';
import { getCleanSpawnEnv, getEngineUserConfigDir } from '../../../utils/index.js';

let _ready = false;
let _initPromise: Promise<void> | null = null;
let _envOverrides: Record<string, string> = {};

/**
 * Returns the isolated Claude config directory under {clopenDir}/engine/claude/user/
 */
export function getClaudeUserConfigDir(): string {
  return getEngineUserConfigDir('claude');
}

/**
 * Resets environment state so the next setupEnvironmentOnce() re-reads
 * the active account token from DB. Called after account switch/delete.
 */
export function resetEnvironment(): void {
  _ready = false;
  _initPromise = null;
  _envOverrides = {};
}

/**
 * Idempotent, concurrency-safe environment setup.
 * Multiple concurrent calls share a single initialization promise.
 */
export async function setupEnvironmentOnce(): Promise<void> {
  if (_ready) return;
  if (_initPromise) return _initPromise;

  _initPromise = _doSetup();
  try {
    await _initPromise;
  } catch (error) {
    _initPromise = null;
    throw error;
  }
}

/**
 * Returns the env dictionary for SDK Options.env.
 * Merges process.env with our overrides so the SDK subprocess
 * inherits everything it needs.
 *
 * The OAuth token is that of `accountId` when given, else of the active
 * account.
 *
 * `extraEnv` is applied last and carries per-turn values the caller resolved —
 * in practice the requester's git identity, so a `git commit` the agent runs
 * through its shell tool is authored by the same person the Git panel would
 * attribute it to.
 */
export function getEngineEnv(
  accountId?: number,
  extraEnv?: Record<string, string>
): Record<string, string> {
  // Start from clean env (no Bun/npm/Vite pollution)
  const env = getCleanSpawnEnv();
  // Apply our overrides
  Object.assign(env, _envOverrides);

  // The token is read from the account row on every call, never cached: an
  // OAuth sign-in's token is renewed in place every few hours (see ./oauth.ts),
  // and a cached copy would outlive it.
  try {
    const account = accountId !== undefined
      ? engineQueries.getAccount(accountId)
      : engineQueries.getActiveAccountForEngine('claude-code');
    const token = claudeAccessToken(account?.credential);
    if (account && token) {
      env['CLAUDE_CODE_OAUTH_TOKEN'] = token;
      if (accountId !== undefined) debug.log('engine', `Claude Code: Per-session account override → "${account.name}"`);
    }
  } catch {
    // DB not ready — no token; the CLI reports it is not signed in.
  }

  if (extraEnv) Object.assign(env, extraEnv);

  return env;
}

async function _doSetup(): Promise<void> {
  const overrides: Record<string, string> = {};

  // Bypass permissions for Claude Code
  overrides['CLAUDE_CODE_PERMISSION_MODE'] = 'bypassPermissions';
  // The CLI reports when it is idle, so the adapter can tell "this turn is
  // done but background work will start another" from "nothing left to do"
  // (see adapters/claude/input-gate.ts).
  overrides['CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS'] = '1';

  // Isolate Claude config to ~/.clopen/claude/user/
  const claudeUserDir = getClaudeUserConfigDir();
  await ensureDirectory(claudeUserDir);
  overrides['CLAUDE_CONFIG_DIR'] = claudeUserDir;

  // Terminal environment variables
  overrides['FORCE_COLOR'] = '1';
  overrides['COLORTERM'] = 'truecolor';
  if (!process.env.TERM) {
    overrides['TERM'] = 'xterm-256color';
  }

  _envOverrides = overrides;
  _ready = true;
  debug.log('engine', '✅ Environment configured (one-time setup)');
}

async function ensureDirectory(dirPath: string): Promise<void> {
  try {
    await Bun.file(dirPath).stat();
  } catch {
    // Directory doesn't exist, create via temp file workaround
    const tempFile = join(dirPath, '.init');
    await Bun.write(tempFile, '');
    try {
      if (await Bun.file(tempFile).exists()) {
        if (process.platform === 'win32') {
          await Bun.spawn(['cmd', '/c', 'del', '/f', '/q', tempFile.replace(/\//g, '\\')], {
            stdout: 'ignore', stderr: 'ignore'
          }).exited;
        } else {
          await Bun.spawn(['rm', '-f', tempFile], {
            stdout: 'ignore', stderr: 'ignore'
          }).exited;
        }
      }
    } catch {
      // Ignore cleanup errors
    }
  }
}
