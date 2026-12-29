/**
 * System Tool Install Handlers
 *
 * HTTP-style routes start/cancel installs and look up session state.
 * Server → client events stream stdout/stderr lines and signal the
 * final status. Install sessions are created on the backend and keyed
 * by a server-generated session id; clients only pick the tool id.
 */

import { t } from 'elysia';
import { createRouter } from '$shared/utils/ws-server';
import { debug } from '$shared/utils/logger';
import {
	startInstall,
	cancelInstall,
	getSession,
	InstallAlreadyRunningError,
	InstallNotAutoInstallableError
} from '$backend/engine/install-runner';

const TOOL_UNION = t.Union([
	t.Literal('git'),
	t.Literal('claude'),
	t.Literal('opencode'),
	t.Literal('copilot'),
	t.Literal('codex'),
	t.Literal('qwen'),
	t.Literal('pi'),
	t.Literal('cline'),
	t.Literal('grok-build'),
	t.Literal('chrome'),
	t.Literal('mobile-java'),
	t.Literal('mobile-android-cli'),
	t.Literal('mobile-android-sdk'),
	t.Literal('mobile-android-avd'),
	t.Literal('mobile-fvm'),
	t.Literal('mobile-flutter-version'),
]);

const ANDROID_AVD_SCHEMA = t.Object({
	apiLevel: t.Union([t.Literal(35), t.Literal(36), t.Literal(37)]),
	deviceId: t.Union([t.Literal('pixel_8'), t.Literal('pixel_8_pro'), t.Literal('pixel_10'), t.Literal('pixel_10_pro_xl'), t.Literal('pixel_tablet')])
});

const STATUS_UNION = t.Union([
	t.Literal('running'),
	t.Literal('success'),
	t.Literal('failed'),
	t.Literal('cancelled')
]);

export const stackInstallHandler = createRouter()

	.http('stack:install-start', {
		data: t.Object({
			tool: TOOL_UNION,
			acceptLicenses: t.Optional(t.Boolean()),
			flutterVersion: t.Optional(t.String({ minLength: 1, maxLength: 80 })),
			androidAvd: t.Optional(ANDROID_AVD_SCHEMA)
		}),
		response: t.Object({
			sessionId: t.String(),
			tool: TOOL_UNION,
			displayCommand: t.String(),
			startedAt: t.Number()
		})
	}, async ({ data }) => {
		debug.log('path', `install-start requested: tool=${data.tool}`);
		try {
			if ((data.tool === 'mobile-android-sdk' || data.tool === 'mobile-android-avd') && data.acceptLicenses !== true) {
				throw new Error('Accept the Android SDK licenses before installing packages.');
			}
			const session = await startInstall(data.tool, { acceptLicenses: data.acceptLicenses, flutterVersion: data.flutterVersion, androidAvd: data.androidAvd });
			return {
				sessionId: session.id,
				tool: data.tool,
				displayCommand: session.recipe.displayCommand ?? '',
				startedAt: session.startedAt
			};
		} catch (err) {
			if (err instanceof InstallAlreadyRunningError) {
				throw new Error(`Install already running for ${err.tool}`);
			}
			if (err instanceof InstallNotAutoInstallableError) {
				throw new Error(err.message);
			}
			throw err;
		}
	})

	.http('stack:install-cancel', {
		data: t.Object({ sessionId: t.String() }),
		response: t.Object({ cancelled: t.Boolean() })
	}, async ({ data }) => {
		const cancelled = cancelInstall(data.sessionId);
		return { cancelled };
	})

	.http('stack:install-session', {
		data: t.Object({ sessionId: t.String() }),
		response: t.Object({
			session: t.Union([
				t.Null(),
				t.Object({
					sessionId: t.String(),
					tool: TOOL_UNION,
					status: STATUS_UNION,
					exitCode: t.Union([t.Number(), t.Null()]),
					startedAt: t.Number(),
					endedAt: t.Union([t.Number(), t.Null()]),
					totalLines: t.Number(),
					recentLines: t.Array(t.String()),
					displayCommand: t.String()
				})
			])
		})
	}, async ({ data }) => {
		return { session: getSession(data.sessionId) };
	})

	// ═══ Server → client events ═══

	.emit('stack:install-started', t.Object({
		sessionId: t.String(),
		tool: TOOL_UNION,
		displayCommand: t.String(),
		startedAt: t.Number()
	}))

	.emit('stack:install-stream', t.Object({
		sessionId: t.String(),
		tool: TOOL_UNION,
		type: t.Union([t.Literal('stdout'), t.Literal('stderr')]),
		line: t.String()
	}))

	.emit('stack:install-finished', t.Object({
		sessionId: t.String(),
		tool: TOOL_UNION,
		status: STATUS_UNION,
		exitCode: t.Number(),
		endedAt: t.Number()
	}));
