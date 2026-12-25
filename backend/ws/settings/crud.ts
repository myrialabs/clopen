/**
 * Settings CRUD Operations
 *
 * HTTP endpoints for settings management:
 * - Get single setting or all settings
 * - Update single setting
 * - Batch update multiple settings
 */

import { t } from 'elysia';
import { createRouter } from '$shared/utils/ws-server';
import { ws } from '$backend/utils/ws';
import { emitGitSyncChanged } from '$backend/git-sync/events';
import { settingsQueries, engineQueries } from '../../database/queries';
import { SYSTEM_SETTINGS_KEY, writeSystemSettings } from '../../settings/system-settings';
import { initializeEngine } from '../../engine';
import { checkEngineSetup } from '../../engine/engine-setup';
import { registerModels } from '$shared/constants/engines';
import type { EngineType } from '$shared/types/unified';

export const crudHandler = createRouter()
	// Get settings
	.http('settings:get', {
		data: t.Object({
			key: t.Optional(t.String())
		}),
		response: t.Any()
	}, async ({ data, conn }) => {
		if (data.key) {
			const setting = settingsQueries.get(data.key);
			if (!setting) {
				throw new Error('Setting not found');
			}
			return setting;
		} else {
			const settings = settingsQueries.getAll();
			return settings;
		}
	})

	// Update single setting
	.http('settings:update', {
		data: t.Object({
			key: t.String({ minLength: 1 }),
			value: t.Any()
		}),
		response: t.Any()
	}, async ({ data, conn }) => {
		const { key, value } = data;

		if (!key || value === undefined) {
			throw new Error('Key and value are required');
		}

		if (key === SYSTEM_SETTINGS_KEY) {
			// The system blob is never replaced wholesale — a caller sending a
			// partial copy would silently drop every field it does not know about
			// (that is how the onboarding marker used to disappear). Merge instead.
			throw new Error(`Use settings:update-system to change ${SYSTEM_SETTINGS_KEY}`);
		}

		settingsQueries.set(key, value);
		if (key === `user:${ws.getUserId(conn)}:settings`) emitGitSyncChanged(ws.getUserId(conn));
		const setting = settingsQueries.get(key);

		return setting;
	})

	// Merge-update system settings.
	// Sending only the changed keys prevents a partial update from clobbering
	// sibling fields (e.g. the onboarding marker) when a client's in-memory copy
	// of the settings is stale. The merge itself lives in the system-settings
	// module, which is the only writer of that row.
	.http('settings:update-system', {
		data: t.Object({
			patch: t.Record(t.String(), t.Any())
		}),
		response: t.Any()
	}, async ({ data }) => {
		// Sign-in has rules of its own (a password first, this machine only to
		// turn it off, no tunnel to Clopen) — auth:set-mode applies them.
		if ('authMode' in data.patch) throw new Error('Use auth:set-mode to turn sign-in on or off');
		writeSystemSettings(data.patch);
		return settingsQueries.get(SYSTEM_SETTINGS_KEY);
	})

	// Batch update multiple settings
	.http('settings:update-batch', {
		data: t.Object({
			settings: t.Array(
				t.Object({
					key: t.String({ minLength: 1 }),
					value: t.Any()
				})
			)
		}),
		response: t.Any()
	}, async ({ data, conn }) => {
		const userSettingsKey = `user:${ws.getUserId(conn)}:settings`;
		const updatesUserSettings = data.settings.some(setting => setting.key === userSettingsKey);
		for (const { key, value } of data.settings) {
			if (key && value !== undefined) {
				settingsQueries.set(key, value);
			}
		}
		if (updatesUserSettings) emitGitSyncChanged(ws.getUserId(conn));

		const settings = settingsQueries.getAll();
		return settings;
	})

	// List available models for an engine
	.http('models:list', {
		data: t.Object({
			engine: t.Union([t.Literal('claude-code'), t.Literal('opencode'), t.Literal('copilot'), t.Literal('codex'), t.Literal('qwen'), t.Literal('pi'), t.Literal('cline'), t.Literal('grok-build')])
		}),
		response: t.Array(t.Object({
			engine: t.Object({
				type: t.Union([t.Literal('claude-code'), t.Literal('opencode'), t.Literal('copilot'), t.Literal('codex'), t.Literal('qwen'), t.Literal('pi'), t.Literal('cline'), t.Literal('grok-build')]),
				provider: t.String(),
				model: t.Object({ id: t.String(), name: t.String() }),
				account: t.Object({ id: t.Number(), name: t.String() }),
			}),
			transport: t.Optional(t.String()),
			limit: t.Object({ input: t.Number(), output: t.Number() }),
			modalities: t.Object({
				input: t.Object({ text: t.Boolean(), image: t.Boolean(), audio: t.Boolean(), video: t.Boolean(), pdf: t.Boolean() }),
				output: t.Object({ text: t.Boolean(), image: t.Boolean(), audio: t.Boolean(), video: t.Boolean(), pdf: t.Boolean() }),
			}),
			capabilities: t.Object({
				reasoning: t.Boolean(),
				tools: t.Boolean(),
				structuredOutput: t.Boolean(),
				requiresAuthMode: t.Optional(t.Union([t.Literal('chatgpt'), t.Literal('api_key')])),
			}),
			cost: t.Object({ input: t.Number(), output: t.Number() }),
		}))
	}, async ({ data }) => {
		const engineType: EngineType = data.engine;

		// Gate on engine readiness: don't surface a catalog for an engine whose
		// SDK isn't installed / is out of date (→ Stack), or that requires an
		// account and has none (→ Engines). Mirrors the chat pre-stream gate so
		// the model picker reflects the same install/sign-in state as chat.
		const activeAccount = engineQueries.getActiveAccountForEngine(engineType);
		const setupIssue = await checkEngineSetup(engineType, activeAccount?.id ?? 0);
		if (setupIssue) throw new Error(setupIssue.message);

		// Uniform path for every engine. Each adapter's getAvailableModels()
		// owns the catalog logic (static array or dynamic fetch); this handler
		// just initialises the engine, asks for the catalog, and registers it
		// in the shared registry so backend callers can resolve models too.
		const engine = await initializeEngine(engineType);
		const models = await engine.getAvailableModels();
		registerModels(engineType, models);
		return models;
	});
