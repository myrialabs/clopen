import { t } from 'elysia';
import { basename } from 'node:path';
import { stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createRouter } from '$shared/utils/ws-server';
import { getAndroidAvdDownloadSize, getAndroidEmulatorStatus, inspectMobileDev, isAndroidEmulatorRunning, launchAndroidEmulator, stopAndroidEmulator } from '../../mobile-dev/service';
import { scanFlutterProject } from '../../mobile-dev/project';
import { getCurrentFlutterRun, getFlutterRunStatus, resolveFlutterToolScope, sendFlutterRunInput, startFlutterRun, startFlutterTool, stopFlutterRun } from '../../mobile-dev/flutter-run';
import { addMobileDevEnvironment, inspectMobileDevEnvironment } from '../../mobile-dev/environment';
import { setMobileInstallRoot } from '../../mobile-dev/config';
import { inspectFvm, removeFvmVersion, setFvmGlobalVersion } from '../../mobile-dev/fvm';
import { getLogcatStatus, startLogcat, stopConnectionLogcats, stopLogcat } from '../../mobile-dev/logcat';
import { requireProjectWorkspace } from '../access';
import { resolveFilePath } from '../files/path-access';
import { ws } from '$backend/utils/ws';

const nullableString = t.Union([t.String(), t.Null()]);
const environmentTarget = t.Union([t.Literal('android'), t.Literal('flutter'), t.Literal('fvm'), t.Literal('all')]);
const toolStatus = t.Object({
	installed: t.Boolean(),
	version: nullableString,
	path: nullableString
});

const inspectionSchema = t.Object({
	installRoot: t.Union([t.String(), t.Null()]),
	flutter: t.Intersect([toolStatus, t.Object({ dartVersion: nullableString })]),
	androidCli: toolStatus,
	androidStudio: toolStatus,
	androidSdk: t.Intersect([
		toolStatus,
		t.Object({ platforms: t.Array(t.String()), buildTools: t.Array(t.String()) })
	]),
	adb: toolStatus,
	emulator: t.Intersect([
		toolStatus,
		t.Object({
			avds: t.Array(t.String()),
			avdProfiles: t.Array(t.Object({ name: t.String(), deviceId: nullableString, apiLevel: t.Union([t.Number(), t.Null()]) }))
		})
	]),
	java: toolStatus,
	devices: t.Array(
		t.Object({ serial: t.String(), status: t.String(), model: nullableString, emulator: t.Boolean() })
	)
});

const flutterRunSnapshotSchema = t.Object({
	sessionId: t.String(),
	action: t.Union([t.Literal('run'), t.Literal('doctor'), t.Literal('licenses'), t.Literal('clean'), t.Literal('pub-get'), t.Literal('analyze')]),
	status: t.Union([t.Literal('running'), t.Literal('stopping'), t.Literal('exited'), t.Literal('failed')]),
	command: t.String(),
	exitCode: t.Union([t.Number(), t.Null()]),
	output: t.Array(t.Object({ sequence: t.Number(), data: t.String() })),
	nextSequence: t.Number(),
	truncated: t.Boolean()
});

export const mobileDevRouter = createRouter()
	.http('mobile-dev:inspect', { data: t.Object({}), response: inspectionSchema }, async () =>
		inspectMobileDev()
	)
	.http(
		'mobile-dev:avd-download-size',
		{
			data: t.Object({ apiLevel: t.Union([t.Literal(35), t.Literal(36), t.Literal(37)]) }),
			response: t.Object({
				abi: t.Union([t.Literal('arm64-v8a'), t.Literal('x86_64')]),
				downloadSizeBytes: t.Number()
			})
		},
		async ({ data }) => getAndroidAvdDownloadSize(data.apiLevel)
	)
	.http(
		'mobile-dev:fvm-state',
		{
			data: t.Object({}),
			response: t.Object({
				installed: t.Boolean(),
				path: nullableString,
				cachePath: nullableString,
				globalVersion: nullableString,
				versions: t.Array(t.Object({
					name: t.String(),
					flutterVersion: t.String(),
					dartVersion: nullableString,
					directory: t.String(),
					isSetup: t.Boolean()
				})),
				availableVersions: t.Array(t.Object({ version: t.String(), channel: t.String(), releaseDate: nullableString }))
			})
		},
		async () => inspectFvm()
	)
	.http(
		'mobile-dev:fvm-global',
		{
			data: t.Object({ version: t.String({ minLength: 1, maxLength: 80 }) }),
			response: t.Object({ globalVersion: t.String() })
		},
		async ({ data }) => ({ globalVersion: await setFvmGlobalVersion(data.version) })
	)
	.http(
		'mobile-dev:fvm-remove',
		{
			data: t.Object({ version: t.String({ minLength: 1, maxLength: 80 }) }),
			response: t.Object({ removedVersion: t.String() })
		},
		async ({ data }) => ({ removedVersion: await removeFvmVersion(data.version) })
	)
	.http(
		'mobile-dev:scan-project',
		{
			data: t.Union([
				t.Object({ projectId: t.String({ minLength: 1, maxLength: 128 }) }),
				t.Object({ path: t.String({ minLength: 1, maxLength: 4096 }) })
			]),
			response: t.Object({
				projectId: nullableString,
				projectName: t.String(),
				isFlutterProject: t.Boolean(),
				flutterConstraint: nullableString,
				dartConstraint: nullableString,
				makeTargets: t.Array(t.String())
			})
		},
		async ({ data, conn }) => {
			if ('projectId' in data) {
				const { project, root } = requireProjectWorkspace(conn, data.projectId);
				return scanFlutterProject(project.id, project.name, root);
			}
			const root = await resolveFilePath(data.path);
			if (!(await stat(root)).isDirectory()) throw new Error('Select a project folder.');
			return scanFlutterProject(null, basename(root) || root, root);
		}
	)
	.http(
		'mobile-dev:set-install-root',
		{
			data: t.Object({ path: t.String({ minLength: 1, maxLength: 4096 }) }),
			response: t.Object({ installRoot: t.String() })
		},
		async ({ data }) => ({ installRoot: setMobileInstallRoot(data.path) })
	)
	.http(
		'mobile-dev:launch',
		{
			data: t.Object({ avdName: t.String({ minLength: 1, maxLength: 128 }) }),
			response: t.Object({ started: t.Boolean() })
		},
		async ({ data }) => {
			await launchAndroidEmulator(data.avdName);
			return { started: true };
		}
	)
	.http(
		'mobile-dev:emulator-status',
		{
			data: t.Object({ avdName: t.String({ minLength: 1, maxLength: 128 }) }),
			response: t.Object({ running: t.Boolean(), ready: t.Boolean() })
		},
		async ({ data }) => getAndroidEmulatorStatus(data.avdName)
	)
	.http(
		'mobile-dev:emulator-stop',
		{
			data: t.Object({ avdName: t.String({ minLength: 1, maxLength: 128 }) }),
			response: t.Object({ stopped: t.Boolean() })
		},
		async ({ data }) => {
			await stopAndroidEmulator(data.avdName);
			return { stopped: true };
		}
	)
	.http(
		'mobile-dev:emulator-running',
		{
			data: t.Object({}),
			response: t.Object({ running: t.Boolean() })
		},
		async () => ({ running: await isAndroidEmulatorRunning() })
	)
	.http(
		'mobile-dev:run-start',
		{
			data: t.Union([
				t.Object({
					projectId: t.String({ minLength: 1, maxLength: 128 }),
					avdName: t.String({ minLength: 1, maxLength: 128 }),
					runArguments: t.Optional(t.String({ maxLength: 2048 })),
					makeTarget: t.Optional(t.String({ maxLength: 128 }))
				}),
				t.Object({
					path: t.String({ minLength: 1, maxLength: 4096 }),
					avdName: t.String({ minLength: 1, maxLength: 128 }),
					runArguments: t.Optional(t.String({ maxLength: 2048 })),
					makeTarget: t.Optional(t.String({ maxLength: 128 }))
				})
			]),
			response: t.Object({ sessionId: t.String(), command: t.String() })
		},
		async ({ data, conn }) => {
			let projectId: string | null = null;
			let projectPath: string;
			if ('projectId' in data) {
				const workspace = requireProjectWorkspace(conn, data.projectId);
				projectId = workspace.project.id;
				projectPath = workspace.root;
			} else {
				projectPath = await resolveFilePath(data.path);
				if (!(await stat(projectPath)).isDirectory()) throw new Error('Select a Flutter project folder.');
			}
			const connectionId = ws.getConnectionId(conn);
			if (!connectionId) throw new Error('WebSocket connection is not ready.');
			return startFlutterRun({
				projectId,
				projectPath,
				avdName: data.avdName,
				runArguments: data.runArguments,
				makeTarget: data.makeTarget,
				connectionId,
				userId: ws.getUserId(conn)
			});
		}
	)
	.http(
		'mobile-dev:flutter-tool-start',
		{
			data: t.Object({
				action: t.Union([t.Literal('doctor'), t.Literal('licenses'), t.Literal('clean'), t.Literal('pub-get'), t.Literal('analyze')]),
				projectId: t.Optional(t.String({ minLength: 1, maxLength: 128 })),
				path: t.Optional(t.String({ minLength: 1, maxLength: 4096 }))
			}),
			response: t.Object({ sessionId: t.String(), command: t.String() })
		},
		async ({ data, conn }) => {
			const scope = resolveFlutterToolScope(data.action, data);
			let projectId: string | null = null;
			let projectPath: string;
			if (data.projectId) {
				const workspace = requireProjectWorkspace(conn, data.projectId);
				projectId = workspace.project.id;
				projectPath = workspace.root;
			} else if (data.path) {
				projectPath = await resolveFilePath(data.path!);
				if (!(await stat(projectPath)).isDirectory()) throw new Error('Select a Flutter project folder.');
			} else if (scope === 'toolchain') {
				projectPath = tmpdir();
			} else {
				throw new Error('Select a project or folder first.');
			}
			const connectionId = ws.getConnectionId(conn);
			if (!connectionId) throw new Error('WebSocket connection is not ready.');
			return startFlutterTool(data.action, {
				projectId,
				projectPath,
				connectionId,
				userId: ws.getUserId(conn)
			});
		}
	)
	.http(
		'mobile-dev:run-status',
		{
			data: t.Object({ sessionId: t.String({ minLength: 1, maxLength: 128 }), after: t.Number({ minimum: 0 }) }),
			response: flutterRunSnapshotSchema
		},
		async ({ data, conn }) => {
			const connectionId = ws.getConnectionId(conn);
			if (!connectionId) throw new Error('WebSocket connection is not ready.');
			return getFlutterRunStatus(data.sessionId, connectionId, ws.getUserId(conn), data.after);
		}
	)
	.http(
		'mobile-dev:logcat-start',
		{
			data: t.Object({ deviceSerial: t.String({ minLength: 1, maxLength: 256 }) }),
			response: t.Object({ sessionId: t.String(), deviceSerial: t.String(), deviceModel: nullableString, emulator: t.Boolean() })
		},
		async ({ data, conn }) => {
			const connectionId = ws.getConnectionId(conn);
			if (!connectionId) throw new Error('WebSocket connection is not ready.');
			const userId = ws.getUserId(conn);
			let closed = false;
			const cleanup = () => { closed = true; stopConnectionLogcats(connectionId); };
			ws.addCleanup(conn, cleanup);
			try {
				const result = await startLogcat(data.deviceSerial, connectionId, userId);
				if (closed) stopConnectionLogcats(connectionId);
				return result;
			} catch (cause) {
				ws.removeCleanup(conn, cleanup);
				throw cause;
			}
		}
	)
	.http(
		'mobile-dev:logcat-status',
		{
			data: t.Object({ sessionId: t.String({ minLength: 1, maxLength: 128 }), after: t.Number({ minimum: 0 }) }),
			response: t.Object({
				sessionId: t.String(),
				deviceSerial: t.String(),
				deviceModel: nullableString,
				emulator: t.Boolean(),
				status: t.Union([t.Literal('running'), t.Literal('stopping'), t.Literal('stopped'), t.Literal('failed')]),
				exitCode: t.Union([t.Number(), t.Null()]),
				output: t.Array(t.Object({ sequence: t.Number(), data: t.String() })),
				nextSequence: t.Number(),
				truncated: t.Boolean()
			})
		},
		async ({ data, conn }) => {
			const connectionId = ws.getConnectionId(conn);
			if (!connectionId) throw new Error('WebSocket connection is not ready.');
			return getLogcatStatus(data.sessionId, connectionId, ws.getUserId(conn), data.after);
		}
	)
	.http(
		'mobile-dev:logcat-stop',
		{
			data: t.Object({ sessionId: t.String({ minLength: 1, maxLength: 128 }) }),
			response: t.Object({ stopping: t.Boolean() })
		},
		async ({ data, conn }) => {
			const connectionId = ws.getConnectionId(conn);
			if (!connectionId) throw new Error('WebSocket connection is not ready.');
			return stopLogcat(data.sessionId, connectionId, ws.getUserId(conn));
		}
	)
	.http(
		'mobile-dev:run-current',
		{
			data: t.Object({}),
			response: t.Union([t.Null(), flutterRunSnapshotSchema])
		},
		async ({ conn }) => {
			const connectionId = ws.getConnectionId(conn);
			if (!connectionId) return null;
			return getCurrentFlutterRun(connectionId, ws.getUserId(conn));
		}
	)
	.http(
		'mobile-dev:run-input',
		{
			data: t.Object({
				sessionId: t.String({ minLength: 1, maxLength: 128 }),
				input: t.Union([t.Literal('hot-reload'), t.Literal('hot-restart'), t.Literal('license-accept'), t.Literal('license-reject')])
			}),
			response: t.Object({ sent: t.Boolean() })
		},
		async ({ data, conn }) => {
			const connectionId = ws.getConnectionId(conn);
			if (!connectionId) throw new Error('WebSocket connection is not ready.');
			return { sent: sendFlutterRunInput(data.sessionId, connectionId, ws.getUserId(conn), data.input) };
		}
	)
	.http(
		'mobile-dev:run-stop',
		{
			data: t.Object({ sessionId: t.String({ minLength: 1, maxLength: 128 }) }),
			response: t.Object({ stopping: t.Boolean() })
		},
		async ({ data, conn }) => {
			const connectionId = ws.getConnectionId(conn);
			if (!connectionId) throw new Error('WebSocket connection is not ready.');
			return { stopping: stopFlutterRun(data.sessionId, connectionId, ws.getUserId(conn)) };
		}
	)
	.http(
		'mobile-dev:environment-status',
		{
			data: t.Object({ target: t.Optional(environmentTarget) }),
			response: t.Object({
				supported: t.Boolean(),
				configured: t.Boolean(),
				canConfigure: t.Boolean(),
				target: nullableString,
				javaPath: nullableString,
				javaFromSystem: t.Boolean(),
				missingEntries: t.Array(t.String())
			})
		},
		async ({ data }) => inspectMobileDevEnvironment(data.target)
	)
	.http(
		'mobile-dev:add-to-path',
		{
			data: t.Object({ target: t.Optional(environmentTarget) }),
			response: t.Object({
				supported: t.Boolean(),
				configured: t.Boolean(),
				canConfigure: t.Boolean(),
				target: nullableString,
				javaPath: nullableString,
				javaFromSystem: t.Boolean(),
				missingEntries: t.Array(t.String())
			})
		},
		async ({ data }) => addMobileDevEnvironment(data.target)
	);
