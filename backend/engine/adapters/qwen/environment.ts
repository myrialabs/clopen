/**
 * Environment configuration for the Qwen Code engine.
 *
 * Builds an env dictionary to pass via the SDK's `env` option (the SDK
 * forwards it into the spawned `qwen` subprocess). We intentionally do NOT
 * mutate `process.env` — multiple projects can stream concurrently.
 *
 * Auth model: paste-token, per-account.
 *   `engine_accounts.credential` carries a JSON blob (see ./credential.ts):
 *   `{ apiKey, preset }`. The chosen preset (DashScope CN/INTL, OpenRouter,
 *   Fireworks) decides the base URL — there's no per-account override.
 *
 * `qwen-oauth` (the CLI's browser sign-in flow that writes `~/.qwen/`) is
 * intentionally not wired into the SDK path: the SDK README states it isn't
 * recommended because credentials need periodic refresh, and Alibaba
 * deprecated the free-tier OAuth in April 2026.
 */

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { engineQueries } from '$backend/database/queries/engine-queries';
import type { EngineAccount } from '$backend/database/queries/engine-queries';
import { getCleanSpawnEnv } from '$backend/utils/index.js';
import { debug } from '$shared/utils/logger';
import { parseQwenCredential, resolveQwenBaseUrl } from './credential';
import { getQwenRuntimeDir } from './session-store';

/**
 * Settings Clopen forces on every Qwen CLI run, via the CLI's system-settings
 * tier (highest precedence, so neither ~/.qwen nor a repo's .qwen/ can turn
 * them back on).
 *
 * Managed auto-memory (on by default since the 0.1.17 CLI) runs an extraction
 * agent after every turn and holds the `result` back until it finishes — a
 * minute or more of extra model calls on the user's key, with the chat stuck
 * on "working" the whole time. It also writes memories into the CLI's own
 * store, which no other engine reads; Clopen owns memory for every engine.
 *
 * `agents.defaultBackground` became `true` in the 0.30 CLI (SDK 0.1.56): every
 * sub-agent the model starts would run in the background unless it asked
 * otherwise. Clopen keeps the earlier behaviour, which is also how Claude Code
 * behaves under the SDK: a sub-agent runs inline, and goes to the background
 * only when the model passes `run_in_background: true` (an explicit value
 * outranks this default). Qwen reports background agents only by their start
 * and end, with no way for the host to read or stop them, so making that the
 * path for every sub-agent would hide their progress.
 */
const QWEN_SYSTEM_SETTINGS = {
	memory: {
		enableManagedAutoMemory: false,
		enableManagedAutoDream: false,
	},
	agents: {
		defaultBackground: false,
	},
};

/** The skills one Qwen run may load — see `qwenSkillSettings` in backend/skills. */
export interface QwenSkillSettings {
	directories: string[];
	disabled: string[];
}

/**
 * Write the forced settings file (only when it changed) and return its path.
 *
 * With `skills`, the file also carries which skill folders to add and which
 * skills to hide. That set depends on the session's Profile, and sessions run
 * concurrently, so each distinct set gets its own file (named by its hash)
 * instead of one file two runs would overwrite under each other.
 */
export function ensureQwenSystemSettings(skills?: QwenSkillSettings): string {
	const settings = skills ? { ...QWEN_SYSTEM_SETTINGS, skills } : QWEN_SYSTEM_SETTINGS;
	const content = `${JSON.stringify(settings, null, 2)}\n`;
	const name = skills
		? `clopen-system-settings-${createHash('sha1').update(content).digest('hex').slice(0, 12)}.json`
		: 'clopen-system-settings.json';
	const file = path.join(getQwenRuntimeDir(), name);
	try {
		if (fs.readFileSync(file, 'utf-8') === content) {
			// Still in use: keep it out of the prune below.
			if (skills) fs.utimesSync(file, new Date(), new Date());
			return file;
		}
	} catch {
		/* missing — written below */
	}
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, content);
	if (skills) pruneSkillSettingsFiles(path.dirname(file));
	return file;
}

/** A per-set file left by a run a day ago is not in use; drop it so they don't pile up. */
function pruneSkillSettingsFiles(dir: string): void {
	const cutoff = Date.now() - 24 * 60 * 60 * 1000;
	try {
		for (const name of fs.readdirSync(dir)) {
			if (!/^clopen-system-settings-[0-9a-f]+\.json$/.test(name)) continue;
			const file = path.join(dir, name);
			if (fs.statSync(file).mtimeMs < cutoff) fs.rmSync(file, { force: true });
		}
	} catch {
		/* best effort */
	}
}

export interface QwenEnvResolution {
	env: Record<string, string>;
	accountName: string;
	preset: string;
	baseUrl: string;
}

/**
 * Build the env dictionary to forward to the Qwen Code subprocess.
 *
 * When `accountId` is provided, that specific account's credential is used;
 * otherwise the active account for the engine is read from the DB.
 *
 * Returns `null` when no account is available or the API key is empty —
 * caller should surface a friendly error rather than spawning the CLI with
 * bad/empty credentials.
 */
export function getEngineEnv(accountId?: number): QwenEnvResolution | null {
	const env = getCleanSpawnEnv();

	let account: EngineAccount | null;
	if (accountId !== undefined) {
		account = engineQueries.getAccount(accountId);
	} else {
		account = engineQueries.getActiveAccountForEngine('qwen');
	}

	if (!account) {
		debug.warn('engine', 'Qwen Code: no active account configured');
		return null;
	}

	const credential = parseQwenCredential(account.credential);
	if (!credential.apiKey) {
		debug.warn('engine', `Qwen Code: account "${account.name}" has no API key`);
		return null;
	}

	const baseUrl = resolveQwenBaseUrl(credential);
	if (!baseUrl) {
		debug.warn('engine', `Qwen Code: account "${account.name}" uses preset "${credential.preset}" but has no base URL configured`);
		return null;
	}

	env['OPENAI_API_KEY'] = credential.apiKey;
	env['OPENAI_BASE_URL'] = baseUrl;
	// Isolate Qwen's runtime output (chats/sessions, history, logs, tmp) to
	// {clopenDir}/engine/qwen/user/ instead of the shared ~/.qwen. Mirrors the path
	// the session store reads from (see ./session-store.ts). The CLI's global
	// settings.json stays in ~/.qwen — there is no env override for it — but
	// Clopen uses paste-token auth so that file is irrelevant here.
	env['QWEN_RUNTIME_DIR'] = getQwenRuntimeDir();
	// Replaces the machine-wide system settings file for these runs only
	// (`/Library/Application Support/QwenCode/settings.json` and friends).
	env['QWEN_CODE_SYSTEM_SETTINGS_PATH'] = ensureQwenSystemSettings();
	// Strip any inherited Qwen OAuth hints — if the host shell exports them
	// the bundled CLI prefers the OAuth path even when API-key env vars are
	// present, surfacing the "OAuth free tier discontinued" error.
	delete env['QWEN_OAUTH_TOKEN'];
	delete env['QWEN_AUTH_TYPE'];

	debug.log('engine', `Qwen Code: using account "${account.name}" (preset ${credential.preset})`);
	return {
		env,
		accountName: account.name,
		preset: credential.preset,
		baseUrl,
	};
}
