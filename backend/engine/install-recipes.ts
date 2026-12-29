/**
 * System Tool Install Recipes
 *
 * Data-driven registry of install commands for system tools that clopen
 * depends on (Git, Claude Code, OpenCode, Chrome for puppeteer). Each
 * recipe is platform-aware and privilege-aware: when the runner cannot
 * reasonably complete the install non-interactively (e.g. `apt` without
 * root, `choco` without Administrator), the recipe is marked
 * `autoInstallable: false` and the frontend renders a copy-command
 * fallback instead of the install button.
 *
 * Recipes also carry manual instructions so the frontend can always
 * surface a copy-able command and a docs link, regardless of platform.
 */

import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { debug } from '$shared/utils/logger';
import { isElevated } from '$backend/utils/privilege';
import { getClopenDir } from '$backend/utils/paths';
import { resolveBinary, resolveBinaryWithRefresh } from '$backend/utils/cli';
import { resolveStaticCurlAsset } from '$backend/utils/static-curl';
import { DEFAULT_ANDROID_AVD, getAndroidAvdLabel, getAndroidAvdName, type AndroidAvdSelection } from '$shared/types/mobile-dev';
import { getStackEnginesDir, readEngineSdkVersion, getRequiredSdkVersion } from './sdk-loader';
import { engineCliInstallArg, engineCliTrustedPackages, getEngineCliSpec, getRequiredEngineCliSpec, resolveEngineCli } from './engine-cli';
import { getMobileInstallRoot } from '../mobile-dev/config';
import { resolveFvmBinary } from '../mobile-dev/fvm';
import { isAndroidAvdInstalled } from '../mobile-dev/service';
import { resolveAndroidSdkPath, resolveAndroidTool, resolveJavaToolchain } from '../mobile-dev/toolchain';

export type ToolId =
	| 'git'
	| 'claude'
	| 'opencode'
	| 'copilot'
	| 'codex'
	| 'qwen'
	| 'pi'
	| 'cline'
	| 'grok-build'
	| 'chrome'
	| 'mobile-java'
	| 'mobile-android-cli'
	| 'mobile-android-sdk'
	| 'mobile-android-avd'
	| 'mobile-fvm'
	| 'mobile-flutter-version';

export interface ManualInstruction {
	label: string;
	command: string;
	docs?: string;
}

export interface Recipe {
	tool: ToolId;
	autoInstallable: boolean;
	/** Reason displayed when autoInstallable is false. */
	unavailableReason?: string;
	/** Spawn arg vector when autoInstallable. */
	command?: string[];
	/** Working directory for the spawned install (e.g. the managed stack dir for engines). */
	cwd?: string;
	/** Optional shell to wrap command (e.g. sh -c for pipe chains). */
	shell?: { program: string; args: string[] };
	/**
	 * True when the install command (or script it downloads) shells out
	 * to `curl`. When set, the runner ensures curl is on PATH —
	 * downloading a SHA-pinned static curl from stunnel/static-curl if
	 * the system lacks one.
	 */
	requiresCurl?: boolean;
	/**
	 * When requiresCurl is true and the system has no curl, this carries
	 * the pinned asset metadata so the frontend can surface URL + SHA256
	 * in the install confirmation dialog for explicit user consent.
	 * Undefined when system curl is already present or no asset covers
	 * the current platform/arch.
	 */
	pendingCurlDownload?: { version: string; url: string; sha256: string; archKey: string };
	/** Human-readable command string for confirmation dialog preview. */
	displayCommand?: string;
	/** Extra env vars for the install subprocess. */
	env?: Record<string, string>;
	/** Missing prerequisites (other tools that must be installed first). */
	missingPrereqs: ToolId[];
	/** Manual-install options shown regardless of autoInstallable. */
	manualInstructions: ManualInstruction[];
}

export interface ToolStatus {
	tool: ToolId;
	installed: boolean;
	version: string | null;
	/** Where the binary was found (e.g. "/usr/bin/git", "system", "~/.clopen/bin"). */
	source: string | null;
	/** Version clopen pins for this engine SDK (engines only); omitted for host tools. */
	requiredVersion?: string | null;
	/** True when the engine SDK is installed but at a different version than required. */
	needsUpdate?: boolean;
}

// ─────────────────────────────────────────────────────────────────────────────
// Engine SDK packages (SSOT: versions read from package.json)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Engine → the npm package(s) clopen must install to run that engine on demand.
 * The FIRST entry is the SDK clopen imports (used for install-state detection);
 * any extras pin something the SDK would otherwise float — a sibling package
 * (pi, cline) or an unmet PEER dependency.
 *
 * Peers are the subtle case. `@anthropic-ai/claude-agent-sdk` declares
 * `@anthropic-ai/sdk`, `@modelcontextprotocol/sdk` and `zod` as peers and ships
 * no copy of its own, so installing the SDK alone lets bun resolve all three at
 * `@latest` inside the stack dir — clopen would then type-check against the
 * versions in its own package.json while the adapter loads different ones at
 * runtime (observed: pinned `@anthropic-ai/sdk` 0.100.1 vs 0.115.0 installed).
 * Listing them here holds them to the same pin. Engines whose SDK depends on
 * these packages directly (copilot, cursor, qwen) need no entry: their own
 * range governs, and bun nests a separate copy when it disagrees.
 *
 * Versions are read from package.json (the single source of truth), so an
 * on-demand install always matches the exact version clopen was tested against.
 * Every package listed here must therefore be declared in package.json —
 * `install-recipes.test.ts` enforces that, since an undeclared one would
 * silently install as `@latest`.
 */
export const ENGINE_PACKAGES: Partial<Record<ToolId, string[]>> = {
	claude: [
		'@anthropic-ai/claude-agent-sdk',
		'@anthropic-ai/sdk',
		'@modelcontextprotocol/sdk',
		'zod'
	],
	// OpenCode 2 runs in process: `@opencode/sdk` carries the whole host
	// (server, core, client), so there is no separate CLI package any more.
	opencode: ['@opencode/sdk'],
	copilot: ['@microsoft/copilot-sdk'],
	codex: ['@openai/codex-sdk'],
	qwen: ['@qwen-code/sdk'],
	// Pi's packages ship in lockstep. 1.0.1–1.2 tied them together with `^`
	// ranges and no shrinkwrap; 1.3+ pins them exactly, but every sibling stays
	// listed so a release that loosens them again can't mix into this install.
	pi: [
		'@earendil-works/pi-coding-agent',
		'@earendil-works/pi-ai',
		'@earendil-works/pi-agent-core',
		'@earendil-works/pi-mcp',
		'@earendil-works/pi-codemode',
		'@earendil-works/pi-tui',
		'@earendil-works/pi-telemetry',
		'@earendil-works/pi-schema'
	],
	cline: ['@cline/sdk', '@cline/agents'],
	'grok-build': ['@cursor/sdk'],
};

/**
 * Names an engine's SDK was published under before it was renamed, newest
 * first. A stack dir holding one of them belongs to a user who installed the
 * engine with an older clopen: Stack reports it installed and out of date (the
 * same Update action installs the current package) instead of "not installed",
 * and the fresh-machine bootstrap does not mistake it for an engine-less
 * machine. The old package stays declared until the engine's current SDK is
 * installed, then the usual prune removes it.
 */
export const LEGACY_ENGINE_PACKAGES: Partial<Record<ToolId, string[]>> = {
	// Renamed with SDK v2 (GitHub Copilot SDK → Microsoft Copilot SDK).
	copilot: ['@github/copilot-sdk'],
};

/** The legacy SDK of an engine still in the stack dir, while its current SDK is not. */
export function installedLegacyEngineSdk(tool: ToolId): { packageName: string; version: string } | null {
	const current = ENGINE_PACKAGES[tool]?.[0];
	if (!current || readEngineSdkVersion(current)) return null;
	for (const packageName of LEGACY_ENGINE_PACKAGES[tool] ?? []) {
		const version = readEngineSdkVersion(packageName);
		if (version) return { packageName, version };
	}
	return null;
}

/**
 * Every package clopen may declare in the stack project: each engine's
 * packages plus the CLI packages installed beside them. Anything else declared
 * there was dropped from this list by a later clopen (Copilot's CLI, once the
 * SDK began shipping its own runtime) and is pruned after the next install.
 */
export function knownStackEnginePackages(): Set<string> {
	const legacy = (Object.keys(LEGACY_ENGINE_PACKAGES) as ToolId[])
		.map(installedLegacyEngineSdk)
		.flatMap(found => (found ? [found.packageName] : []));
	return new Set([...Object.values(ENGINE_PACKAGES).flat(), ...engineCliTrustedPackages(), ...legacy]);
}

function isEngineTool(tool: ToolId): boolean {
	return tool in ENGINE_PACKAGES;
}

/**
 * `bun add` arg vector for an engine: each package pinned to its package.json
 * version, plus the engine's CLI package when it needs one (see engine-cli.ts).
 * The CLI is pinned through its SDK's version instead of a package.json entry
 * of its own — it is a platform binary, not something to put in devDependencies.
 */
export function engineInstallArgs(tool: ToolId): string[] {
	const packages = ENGINE_PACKAGES[tool] ?? [];
	const args = packages.map(name => {
		const v = getRequiredSdkVersion(name);
		return v ? `${name}@${v}` : name;
	});

	const cli = getEngineCliSpec(tool);
	const cliArg = cli ? engineCliInstallArg(cli) : null;
	if (cliArg) args.push(cliArg);
	return args;
}


// ─────────────────────────────────────────────────────────────────────────────
// Package manager detection
// ─────────────────────────────────────────────────────────────────────────────

type LinuxPkgMgr = 'apt' | 'dnf' | 'pacman' | 'apk' | 'zypper';
type WindowsPkgMgr = 'winget' | 'scoop' | 'choco';

function detectLinuxPkgMgr(): LinuxPkgMgr | null {
	if (resolveBinary('apt-get')) return 'apt';
	if (resolveBinary('dnf')) return 'dnf';
	if (resolveBinary('pacman')) return 'pacman';
	if (resolveBinary('apk')) return 'apk';
	if (resolveBinary('zypper')) return 'zypper';
	return null;
}

function detectWindowsPkgMgr(): WindowsPkgMgr | null {
	if (resolveBinary('winget')) return 'winget';
	if (resolveBinary('scoop')) return 'scoop';
	if (resolveBinary('choco')) return 'choco';
	return null;
}

function detectMacPkgMgr(): 'brew' | null {
	return resolveBinary('brew') ? 'brew' : null;
}

// ─────────────────────────────────────────────────────────────────────────────
// Chrome detection
// ─────────────────────────────────────────────────────────────────────────────

/** Chrome for Testing builds live under `<cache>/chrome/<platform>-<buildId>/`. */
function getClopenChromeCacheDir(): string {
	return join(getClopenDir(), 'bin', 'chrome');
}

function chromeExecutableIn(buildDir: string): string | null {
	const candidates = process.platform === 'darwin'
		? ['chrome-mac-arm64', 'chrome-mac-x64', 'chrome-mac'].map(dir => join(
			buildDir, dir,
			'Google Chrome for Testing.app',
			'Contents', 'MacOS', 'Google Chrome for Testing'
		))
		: process.platform === 'win32'
			? ['chrome-win64', 'chrome-win'].map(dir => join(buildDir, dir, 'chrome.exe'))
			: ['chrome-linux64', 'chrome-linux'].map(dir => join(buildDir, dir, 'chrome'));
	return candidates.find(candidate => existsSync(candidate)) ?? null;
}

/** Numeric compare of dotted build ids (`141.0.7390.54`), highest first. */
function compareBuildIdsDesc(a: string, b: string): number {
	const pa = a.split('.').map(Number);
	const pb = b.split('.').map(Number);
	for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
		const diff = (pb[i] || 0) - (pa[i] || 0);
		if (diff !== 0) return diff;
	}
	return 0;
}

/**
 * Installed Chrome for Testing builds, newest first. `chrome@stable` installs
 * each new build BESIDE the old one, and directory order is alphabetical — so
 * picking the first entry used to keep launching the oldest build after an
 * update. `.metadata` and anything without a binary are skipped.
 */
function listClopenChromeBuilds(): { dir: string; executable: string }[] {
	const cacheDir = getClopenChromeCacheDir();
	if (!existsSync(cacheDir)) return [];
	try {
		return readdirSync(cacheDir)
			.filter(entry => entry.includes('-'))
			.sort((a, b) => compareBuildIdsDesc(a.slice(a.indexOf('-') + 1), b.slice(b.indexOf('-') + 1)))
			.flatMap(entry => {
				const dir = join(cacheDir, entry);
				const executable = chromeExecutableIn(dir);
				return executable ? [{ dir, executable }] : [];
			});
	} catch {
		return [];
	}
}

/**
 * Resolve the newest Chrome for Testing executable under ~/.clopen/bin (the
 * @puppeteer/browsers cache layout) — macOS, Windows, and Linux wherever
 * Google Chrome can't come from the package manager (arm64, no root).
 */
export function resolveClopenChromePath(): string | null {
	return listClopenChromeBuilds()[0]?.executable ?? null;
}

/**
 * Remove build folders an interrupted download left without a browser in
 * them. @puppeteer/browsers takes an existing folder for a finished install
 * and skips the download, so one left behind made every retry "succeed" with
 * nothing to run. Called right before an install, never during one.
 */
export function removeIncompleteChromeBuilds(): string[] {
	const cacheDir = getClopenChromeCacheDir();
	if (!existsSync(cacheDir)) return [];
	const removed: string[] = [];
	try {
		for (const entry of readdirSync(cacheDir)) {
			if (!entry.includes('-')) continue;
			const dir = join(cacheDir, entry);
			if (chromeExecutableIn(dir)) continue;
			rmSync(dir, { recursive: true, force: true });
			removed.push(entry);
		}
	} catch (error) {
		debug.warn('server', 'Could not clean up incomplete Chrome downloads:', error);
	}
	return removed;
}

/**
 * Libraries Chrome needs on Linux, by their Debian/Ubuntu package names (apt
 * picks the `t64` variant on releases that renamed them). A minimal server or
 * container image has few of them, and Chrome then exits at launch.
 */
const CHROME_LINUX_LIBRARIES = [
	'libnss3', 'libnspr4', 'libatk1.0-0', 'libatk-bridge2.0-0', 'libcups2', 'libdrm2',
	'libxkbcommon0', 'libxcomposite1', 'libxdamage1', 'libxfixes3', 'libxrandr2', 'libgbm1',
	'libpango-1.0-0', 'libcairo2', 'libasound2', 'libdbus-1-3', 'fonts-liberation'
];

/** Renamed with a `t64` suffix on Debian 13 / Ubuntu 24.04; apt won't take the old name for them. */
const T64_RENAMED = ['libatk1.0-0', 'libatk-bridge2.0-0', 'libcups2', 'libasound2'];

let chromeLibraryPackages: string[] | null = null;

/** {@link CHROME_LINUX_LIBRARIES} as this system's apt names them. */
export function chromeLinuxLibraries(): string[] {
	if (chromeLibraryPackages) return chromeLibraryPackages;
	let renamed = new Set<string>();
	try {
		const proc = Bun.spawnSync(['apt-cache', 'policy', ...T64_RENAMED.map(name => `${name}t64`)], { stdout: 'pipe', stderr: 'ignore' });
		// Each package is a block: "name:" then "  Candidate: <version>" — "(none)" when there is none.
		renamed = new Set([...proc.stdout.toString().matchAll(/^(\S+)t64:\n(?:\s+.*\n)*?\s+Candidate: [0-9]/gm)].map(match => match[1]));
	} catch {
		// No apt here: the plain names are as good a hint as any.
	}
	chromeLibraryPackages = CHROME_LINUX_LIBRARIES.map(name => (renamed.has(name) ? `${name}t64` : name));
	return chromeLibraryPackages;
}

export function chromeLinuxLibrariesCommand(): string {
	return `sudo apt-get install -y ${chromeLinuxLibraries().join(' ')}`;
}

/**
 * The shared libraries `executable` needs and this Linux system lacks, as ldd
 * names them. Empty when nothing is missing — and on other systems, or when
 * ldd itself is unavailable.
 */
export async function missingChromeLibraries(executable: string): Promise<string[]> {
	if (process.platform !== 'linux') return [];
	try {
		const proc = Bun.spawn(['ldd', executable], { stdout: 'pipe', stderr: 'ignore', stdin: 'ignore' });
		const [out] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
		const missing = out.split('\n')
			.filter(line => line.includes('not found'))
			.map(line => line.trim().split(/\s+/)[0])
			.filter(Boolean);
		return [...new Set(missing)];
	} catch {
		return [];
	}
}

/**
 * Remove every Chrome for Testing build but the newest. Each one is a few
 * hundred MB, and an update never removes its predecessor.
 *
 * Runs at server startup, before anything launches Chrome: right after an
 * update the old build may still be running, and deleting a live app bundle
 * (macOS) or a locked executable (Windows) is not safe. A failed removal is
 * left for the next start.
 */
export function pruneStaleChromeBuilds(): void {
	for (const { dir } of listClopenChromeBuilds().slice(1)) {
		try {
			rmSync(dir, { recursive: true, force: true });
			debug.log('server', `Removed superseded Chrome build: ${dir}`);
		} catch (error) {
			debug.warn('server', `Could not remove superseded Chrome build ${dir}:`, error);
		}
	}
}

function detectSystemChrome(): string | null {
	if (process.platform === 'darwin') {
		const p = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
		return existsSync(p) ? p : null;
	}
	if (process.platform === 'win32') {
		const paths = [
			'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
			'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'
		];
		for (const p of paths) if (existsSync(p)) return p;
		return resolveBinary('chrome');
	}
	// Linux: Google Chrome only (installed via apt/dnf/zypper from dl.google.com).
	const chromePaths = [
		'/opt/google/chrome/chrome',
		'/usr/bin/google-chrome-stable',
		'/usr/bin/google-chrome'
	];
	for (const p of chromePaths) if (existsSync(p)) return p;
	return resolveBinary('google-chrome-stable') ?? resolveBinary('google-chrome');
}

/**
 * Preferred Chrome executable path for puppeteer. Clopen-managed install
 * (macOS/Windows via @puppeteer/browsers → Chrome for Testing) wins over
 * system Google Chrome so the bundled version stays consistent; on Linux
 * only the system Google Chrome path is used.
 */
export function getChromeExecutablePath(): string | null {
	return resolveClopenChromePath() ?? detectSystemChrome();
}

// ─────────────────────────────────────────────────────────────────────────────
// Status detection
// ─────────────────────────────────────────────────────────────────────────────

async function runVersion(binary: string, versionFlag = '--version'): Promise<string | null> {
	try {
		const proc = Bun.spawn([binary, versionFlag], { stdout: 'pipe', stderr: 'pipe' });
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited
		]);
		if (exitCode !== 0) return null;
		const first = (stdout || stderr).trim().split('\n')[0]?.trim() ?? '';
		return first || null;
	} catch {
		return null;
	}
}

export async function getToolStatus(tool: ToolId, options: { androidAvd?: AndroidAvdSelection } = {}): Promise<ToolStatus> {
	if (tool.startsWith('mobile-')) return mobileToolStatus(tool, options.androidAvd);

	if (tool === 'chrome') {
		const resolved = getChromeExecutablePath();
		if (!resolved) return { tool, installed: false, version: null, source: null };
		const version = await runVersion(resolved);
		const source = resolveClopenChromePath() ? 'clopen' : resolved;
		return { tool, installed: true, version, source };
	}

	if (isEngineTool(tool)) {
		// Engines are detected by the presence of their SDK in the clopen-managed
		// stack dir (installed on demand there) — that is what the adapter loads.
		const sdkPkg = ENGINE_PACKAGES[tool]![0];
		const sdkVersion = readEngineSdkVersion(sdkPkg);
		const requiredVersion = getRequiredSdkVersion(sdkPkg);
		if (!sdkVersion) {
			// Installed under the SDK's old name: out of date, not missing.
			const legacy = installedLegacyEngineSdk(tool);
			if (legacy) return { tool, installed: true, version: legacy.version, source: getStackEnginesDir(), requiredVersion, needsUpdate: true };
			return { tool, installed: false, version: null, source: null, requiredVersion, needsUpdate: false };
		}
		const sdkNeedsUpdate = requiredVersion !== null && sdkVersion !== requiredVersion;

		// Only a CLI the engine cannot run without gates its install state; a CLI
		// the SDK bundles and locates itself arrives with the engine anyway.
		const cliSpec = getRequiredEngineCliSpec(tool);
		if (!cliSpec) {
			return { tool, installed: true, version: sdkVersion, source: getStackEnginesDir(), requiredVersion, needsUpdate: sdkNeedsUpdate };
		}

		// Engines that cannot run without an external CLI (OpenCode) count as
		// installed only when a runnable binary exists. Reporting the SDK alone is
		// what let Stack show "installed" for an engine nothing could spawn.
		const cli = await resolveEngineCli(tool);
		if (!cli) return { tool, installed: false, version: null, source: null, requiredVersion, needsUpdate: false };

		// The CLI is the artifact that actually runs, so it decides the reported
		// version — a user's own older copy on PATH surfaces as "needs update"
		// instead of hiding behind the pinned SDK version.
		const cliNeedsUpdate = requiredVersion !== null && cli.version !== null && cli.version !== requiredVersion;
		return {
			tool,
			installed: true,
			version: cli.version ?? sdkVersion,
			source: cli.path,
			requiredVersion,
			needsUpdate: sdkNeedsUpdate || cliNeedsUpdate
		};
	}

	const resolved = await resolveBinaryWithRefresh(tool);
	if (!resolved) return { tool, installed: false, version: null, source: null };
	const version = await runVersion(resolved);
	if (!version) return { tool, installed: false, version: null, source: null };

	return { tool, installed: true, version, source: resolved };
}

async function mobileToolStatus(tool: ToolId, androidAvd = DEFAULT_ANDROID_AVD): Promise<ToolStatus> {
	if (tool === 'mobile-fvm' || tool === 'mobile-flutter-version') {
		const binary = resolveFvmBinary();
		return { tool, installed: Boolean(binary), version: binary ? await runVersion(binary) : null, source: binary };
	}
	if (tool === 'mobile-android-avd') {
		return { tool, installed: isAndroidAvdInstalled(androidAvd), version: null, source: null };
	}
	const windows = process.platform === 'win32';
	const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || defaultAndroidSdkPath();
	const java = tool === 'mobile-java' ? await resolveJavaToolchain() : null;
	const javaSource = java?.path ?? null;
	const androidSource = existingAndroidPackageManager();
	const hasApi37 = Boolean(sdk && (() => {
		try {
			return hasSdkPlatformName(readdirSync(join(sdk, 'platforms')), 37);
		} catch {
			return false;
		}
	})());
	const installed =
		tool === 'mobile-java' ? Boolean(javaSource && existsSync(javaSource)) :
		tool === 'mobile-android-cli' ? Boolean(androidSource && existsSync(androidSource)) :
		Boolean(sdk && existsSync(join(sdk, 'cmdline-tools', 'latest')) && existsSync(join(sdk, 'platform-tools', windows ? 'adb.exe' : 'adb')) && existsSync(join(sdk, 'emulator', windows ? 'emulator.exe' : 'emulator')) && hasApi37 && existsSync(join(sdk, 'build-tools', '36.0.0')));
	const source =
		tool === 'mobile-java' ? javaSource :
		tool === 'mobile-android-cli' ? androidSource :
		(sdk ?? null);
	let version: string | null = java?.version ?? null;
	if (!version && tool === 'mobile-android-cli' && androidSource) {
		version = await runVersion(androidSource, basename(androidSource).toLowerCase().startsWith('sdkmanager') ? '--version' : '-V');
	}
	if (!version && tool === 'mobile-java' && javaSource) version = await runVersion(javaSource, '-version');
	return { tool, installed, version, source: installed ? source ?? null : null };
}

export function hasSdkPlatformName(platforms: string[], apiLevel: number): boolean {
	const prefix = `android-${apiLevel}`;
	return platforms.some((name) => name === prefix || name.startsWith(`${prefix}.`));
}

const defaultAndroidSdkPath = resolveAndroidSdkPath;
const existingAndroidPackageManager = () => resolveAndroidTool('android') ?? resolveAndroidTool('sdkmanager');
const existingAndroidSdkManager = () => resolveAndroidTool('sdkmanager');
const existingAndroidAvdManager = () => resolveAndroidTool('avdmanager');
const existingAndroidEmulator = () => resolveAndroidTool('emulator');

const FVM_RELEASES_URL = 'https://github.com/btwld/fvm/releases/latest';
const TEMURIN_RELEASES_URL = 'https://github.com/adoptium/temurin17-binaries/releases/latest';
const ANDROID_COMMAND_LINE_TOOLS_URL = 'https://developer.android.com/studio#command-line-tools-only';

function manualFvmRecipe(reason: string): Recipe {
	return {
		tool: 'mobile-fvm',
		autoInstallable: false,
		unavailableReason: reason,
		missingPrereqs: [],
		manualInstructions: [{ label: 'GitHub Releases', command: FVM_RELEASES_URL, docs: FVM_RELEASES_URL }]
	};
}

function manualMobileRecipe(tool: 'mobile-java' | 'mobile-android-cli', reason: string, label: string, url: string): Recipe {
	return { tool, autoInstallable: false, unavailableReason: reason, missingPrereqs: [], manualInstructions: [{ label, command: url, docs: url }] };
}

function resolveJavaInstallRecipe(script: string, installRoot: string | null): Recipe {
	if (!['darwin', 'linux', 'win32'].includes(process.platform)) {
		return manualMobileRecipe('mobile-java', `Temurin JDK 17 is not auto-installable on ${process.platform}.`, 'Temurin JDK 17 releases', TEMURIN_RELEASES_URL);
	}
	const supportedArchitecture = process.platform === 'win32' ? process.arch === 'x64' : process.arch === 'x64' || process.arch === 'arm64';
	if (!supportedArchitecture) {
		return manualMobileRecipe('mobile-java', `Managed Temurin JDK 17 archive install is not available for ${process.platform}/${process.arch}.`, 'Temurin JDK 17 releases', TEMURIN_RELEASES_URL);
	}
	if (!installRoot) return manualMobileRecipe('mobile-java', 'Choose a Mobile Dev install folder first.', 'Temurin JDK 17 releases', TEMURIN_RELEASES_URL);
	return {
		tool: 'mobile-java', autoInstallable: true, missingPrereqs: [], manualInstructions: [],
		command: [process.execPath, script, 'java-archive', installRoot],
		displayCommand: `Download Temurin JDK 17 → ${join(installRoot, 'jdk', '17')}`
	};
}

function resolveAndroidCliInstallRecipe(script: string, installRoot: string | null): Recipe {
	let platform: string | null = null;
	if (process.platform === 'darwin') {
		if (process.arch === 'arm64') platform = 'darwin_arm64';
		else if (process.arch === 'x64') platform = 'darwin_x86_64';
	} else if (process.platform === 'linux') {
		if (process.arch === 'arm64') platform = 'linux_arm64';
		else if (process.arch === 'x64') platform = 'linux_x86_64';
	} else if (process.platform === 'win32' && process.arch === 'x64') {
		platform = 'windows_x86_64';
	}
	if (platform) {
		if (!installRoot) return manualMobileRecipe('mobile-android-cli', 'Choose a Mobile Dev install folder first.', 'Android SDK Command-line Tools', ANDROID_COMMAND_LINE_TOOLS_URL);
		const executable = process.platform === 'win32' ? 'android.exe' : 'android';
		const url = `https://dl.google.com/android/cli/latest/${platform}/${executable}`;
		const sdk = defaultAndroidSdkPath() || join(installRoot, 'android-sdk');
		const target = join(sdk, 'cmdline-tools', 'latest', 'bin', executable);
		return {
			tool: 'mobile-android-cli', autoInstallable: true, missingPrereqs: [], manualInstructions: [],
			command: [process.execPath, script, 'android-cli', installRoot],
			displayCommand: `Download Google Android CLI → ${target} (MD5 verified)`
		};
	}
	return manualMobileRecipe('mobile-android-cli', `Android Command-line Tools are not auto-installable on ${process.platform}/${process.arch}.`, 'Android SDK Command-line Tools', ANDROID_COMMAND_LINE_TOOLS_URL);
}

function resolveFvmInstallRecipe(script: string, installRoot: string | null): Recipe {
	const supportedPlatform = ['darwin', 'linux', 'win32'].includes(process.platform);
	const supportedArch = ['x64', 'arm64', 'arm', 'riscv64'].includes(process.arch);
	if (!supportedPlatform || !supportedArch) return manualFvmRecipe(`FVM archive install is not available for ${process.platform}/${process.arch}.`);
	if (!installRoot) return manualFvmRecipe('Choose a Mobile Dev install folder before installing FVM.');
	return {
		tool: 'mobile-fvm',
		autoInstallable: true,
		missingPrereqs: [],
		manualInstructions: [],
		command: [process.execPath, script, 'fvm-archive', installRoot],
		displayCommand: `Download FVM ${process.platform}/${process.arch} archive → ${join(installRoot, 'fvm-runtime')}`
	};
}

function readVersionFile(path: string | null): string | null {
	if (!path) return null;
	try { return readFileSync(path, 'utf8').trim().split(/\r?\n/, 1)[0] || null; } catch { return null; }
}

// ─────────────────────────────────────────────────────────────────────────────
// Recipe resolution
// ─────────────────────────────────────────────────────────────────────────────

async function resolveGitRecipe(): Promise<Recipe> {
	const base: Recipe = {
		tool: 'git',
		autoInstallable: false,
		missingPrereqs: [],
		manualInstructions: []
	};

	if (process.platform === 'darwin') {
		const mgr = detectMacPkgMgr();
		base.manualInstructions.push({
			label: 'Homebrew',
			command: 'brew install git',
			docs: 'https://git-scm.com/download/mac'
		});
		if (!mgr) {
			base.unavailableReason = 'Homebrew not found. Install Homebrew first.';
			base.manualInstructions.push({
				label: 'Install Homebrew',
				command: '/bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"',
				docs: 'https://brew.sh'
			});
			return base;
		}
		base.autoInstallable = true;
		base.command = ['brew', 'install', 'git'];
		base.displayCommand = 'brew install git';
		return base;
	}

	if (process.platform === 'win32') {
		const mgr = detectWindowsPkgMgr();
		base.manualInstructions.push(
			{ label: 'winget', command: 'winget install --id Git.Git -e', docs: 'https://git-scm.com/download/win' },
			{ label: 'scoop', command: 'scoop install git' },
			{ label: 'Chocolatey', command: 'choco install git -y' }
		);
		if (!mgr) {
			base.unavailableReason = 'No supported package manager found (winget / scoop / choco).';
			return base;
		}
		if (mgr === 'winget') {
			base.autoInstallable = true;
			base.command = ['winget', 'install', '--id', 'Git.Git', '-e', '--accept-source-agreements', '--accept-package-agreements'];
			base.displayCommand = 'winget install --id Git.Git -e';
			return base;
		}
		if (mgr === 'scoop') {
			base.autoInstallable = true;
			base.command = ['scoop', 'install', 'git'];
			base.displayCommand = 'scoop install git';
			return base;
		}
		// choco — requires admin
		const elevated = await isElevated();
		if (!elevated) {
			base.unavailableReason = 'Chocolatey requires Administrator. Run clopen as Administrator or use winget/scoop.';
			return base;
		}
		base.autoInstallable = true;
		base.command = ['choco', 'install', 'git', '-y'];
		base.displayCommand = 'choco install git -y';
		return base;
	}

	// Linux
	const mgr = detectLinuxPkgMgr();
	base.manualInstructions.push(
		{ label: 'apt (Debian/Ubuntu)', command: 'sudo apt update && sudo apt install -y git' },
		{ label: 'dnf (Fedora/RHEL)', command: 'sudo dnf install -y git' },
		{ label: 'pacman (Arch)', command: 'sudo pacman -S --noconfirm git' },
		{ label: 'apk (Alpine)', command: 'sudo apk add git' }
	);
	if (!mgr) {
		base.unavailableReason = 'No supported Linux package manager found.';
		return base;
	}
	const elevated = await isElevated();
	if (!elevated) {
		base.unavailableReason = 'Linux package install requires root. Run the command manually with sudo, or run clopen as root.';
		return base;
	}
	base.autoInstallable = true;
	if (mgr === 'apt') {
		base.shell = { program: 'sh', args: ['-c'] };
		base.command = ['apt-get update && apt-get install -y git'];
		base.displayCommand = 'apt-get update && apt-get install -y git';
	} else if (mgr === 'dnf') {
		base.command = ['dnf', 'install', '-y', 'git'];
		base.displayCommand = 'dnf install -y git';
	} else if (mgr === 'pacman') {
		base.command = ['pacman', '-S', '--noconfirm', 'git'];
		base.displayCommand = 'pacman -S --noconfirm git';
	} else if (mgr === 'apk') {
		base.command = ['apk', 'add', 'git'];
		base.displayCommand = 'apk add git';
	} else if (mgr === 'zypper') {
		base.command = ['zypper', '--non-interactive', 'install', 'git'];
		base.displayCommand = 'zypper --non-interactive install git';
	}
	return base;
}

/**
 * Populate `requiresCurl` and (when the system lacks curl) the pending
 * static-curl download metadata. Returns false when this platform/arch
 * has no pinned asset — caller should mark the recipe unavailable.
 */
function attachCurlRequirement(base: Recipe, toolLabel: string): boolean {
	base.requiresCurl = true;
	if (resolveBinary('curl')) return true;

	const asset = resolveStaticCurlAsset();
	if (!asset) {
		base.unavailableReason = `curl is required by the ${toolLabel} installer, and no static curl is available for ${process.platform}/${process.arch}.`;
		return false;
	}
	base.pendingCurlDownload = {
		version: asset.version,
		url: asset.url,
		sha256: asset.sha256,
		archKey: asset.archKey
	};
	return true;
}

/**
 * Engine install recipe — installs the exact engine SDK package(s) declared in
 * package.json (the single source of truth) into the clopen-managed stack dir
 * (`~/.clopen/stack/engines`), NOT the user's global bun store. Installing the
 * SDK also pulls whatever CLI binary the SDK bundles, plus — for engines whose
 * SDK bundles none (OpenCode) — the separate package that carries the CLI.
 * Versions are pinned, never floated to `latest`.
 */
function resolveEngineRecipe(tool: ToolId): Recipe {
	const args = engineInstallArgs(tool);
	const displayCommand = `bun add ${args.join(' ')}`;
	return {
		tool,
		autoInstallable: true,
		missingPrereqs: [],
		// Engine installs are fully clopen-managed (into ~/.clopen/stack/engines),
		// so there is no separate manual command for the user to run.
		manualInstructions: [],
		command: ['bun', 'add', ...args],
		cwd: getStackEnginesDir(),
		displayCommand
	};
}

// ─────────────────────────────────────────────────────────────────────────────
// Chrome recipe — Puppeteer download (macOS/Windows) or Google Chrome (Linux)
// ─────────────────────────────────────────────────────────────────────────────

const PPTR_CHROME_DOCS = 'https://pptr.dev/browsers-api';

/**
 * The @puppeteer/browsers CLI that came with Clopen (a dependency of
 * puppeteer), run in place: the version Clopen was tested with, nothing to
 * download first, and it unpacks the zip itself. `bun x @puppeteer/browsers`
 * took whatever was latest, and the latest needs an `unzip` program minimal
 * servers lack — the download then failed halfway.
 */
function shellQuote(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

function puppeteerBrowsersCommand(cacheDir: string): { args: string[]; display: string } {
	const install = ['install', 'chrome@stable', '--path', cacheDir];
	try {
		const pkgDir = dirname(Bun.resolveSync('@puppeteer/browsers/package.json', import.meta.dir));
		const version = (JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf-8')) as { version: string }).version;
		const cli = join(pkgDir, 'lib', 'cjs', 'main-cli.js');
		if (existsSync(cli)) {
			return {
				args: [process.execPath, cli, ...install],
				display: `bun x @puppeteer/browsers@${version} install chrome@stable --path "${cacheDir}"`
			};
		}
	} catch {
		// Not resolvable from here — fall back to fetching it.
	}
	return {
		args: ['bun', 'x', '@puppeteer/browsers', ...install],
		display: `bun x @puppeteer/browsers install chrome@stable --path "${cacheDir}"`
	};
}
const CHROME_LINUX_DOCS = 'https://www.google.com/chrome/';

// Google Chrome Linux package URLs. Google only publishes Linux x86_64
// .deb (apt) and .rpm (dnf/zypper) — other distros / arm64 surface manual
// instructions.
const GOOGLE_CHROME_DEB_URL = 'https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb';
const GOOGLE_CHROME_RPM_URL = 'https://dl.google.com/linux/direct/google-chrome-stable_current_x86_64.rpm';

async function resolveChromeRecipe(): Promise<Recipe> {
	const { args: pptrArgs, display: pptrDisplay } = puppeteerBrowsersCommand(join(getClopenDir(), 'bin'));

	// macOS / Windows: Puppeteer downloads Chrome for Testing, self-contained.
	if (process.platform === 'darwin' || process.platform === 'win32') {
		return {
			tool: 'chrome',
			autoInstallable: true,
			missingPrereqs: [],
			manualInstructions: [{
				label: 'Puppeteer browsers CLI',
				command: pptrDisplay,
				docs: PPTR_CHROME_DOCS
			}],
			command: pptrArgs,
			displayCommand: pptrDisplay
		};
	}

	// Linux: Google Chrome deb/rpm for x86_64 (apt/dnf/zypper). Other
	// distros / arm64 are marked non-auto-installable with manual steps.
	return resolveLinuxChromeRecipe();
}

interface LinuxChromeStrategy {
	pkgMgrLabel: string;
	/** Argv-form command to spawn (sh -c <string>). */
	installCommand: string;
	/** User-facing display command (with sudo prefix if interactive). */
	manualCommand: string;
	/** Whether this strategy shells out to curl (for static-curl fallback). */
	requiresCurl?: boolean;
	/** Extra env to inject into the spawn. */
	env?: Record<string, string>;
}

async function resolveLinuxChromeRecipe(): Promise<Recipe> {
	const mgr = detectLinuxPkgMgr();
	const arch = process.arch;
	const { args: pptrArgs, display: pptrDisplay } = puppeteerBrowsersCommand(join(getClopenDir(), 'bin'));

	const manual: ManualInstruction[] = [];
	const strategy = pickLinuxChromeStrategy(mgr, arch);

	if (strategy) {
		manual.push({
			label: `${strategy.pkgMgrLabel} (recommended)`,
			command: strategy.manualCommand,
			docs: CHROME_LINUX_DOCS
		});
	}
	manual.push({
		label: 'Puppeteer browsers CLI',
		command: pptrDisplay,
		docs: PPTR_CHROME_DOCS
	});

	// Try Google Chrome via system package manager (x64, apt/dnf/zypper, requires root).
	if (strategy) {
		const elevated = await isElevated();
		if (elevated) {
			const base: Recipe = {
				tool: 'chrome',
				autoInstallable: false,
				missingPrereqs: [],
				manualInstructions: manual
			};
			if (!strategy.requiresCurl || attachCurlRequirement(base, 'Google Chrome')) {
				base.autoInstallable = true;
				base.shell = { program: 'sh', args: ['-c'] };
				base.command = [strategy.installCommand];
				base.displayCommand = strategy.manualCommand;
				if (strategy.env) base.env = strategy.env;
				return base;
			}
			// curl unavailable for system install — fall through to puppeteer
		}
	}

	// Fallback: puppeteer Chrome for Testing (no root needed, all distros and
	// arm64). It brings the browser, not the system libraries it links to;
	// with root and apt those come first, otherwise the runner names what is
	// missing once the download is done.
	if (mgr === 'apt' && await isElevated()) {
		const libraries = `apt-get update && apt-get install -y --no-install-recommends ${chromeLinuxLibraries().join(' ')}`;
		return {
			tool: 'chrome',
			autoInstallable: true,
			missingPrereqs: [],
			manualInstructions: [{ label: 'Libraries Chrome needs', command: chromeLinuxLibrariesCommand() }, ...manual],
			shell: { program: 'sh', args: ['-c'] },
			command: [`${libraries} && ${pptrArgs.map(shellQuote).join(' ')}`],
			displayCommand: `${chromeLinuxLibrariesCommand()} && ${pptrDisplay}`,
			env: { DEBIAN_FRONTEND: 'noninteractive' }
		};
	}
	return {
		tool: 'chrome',
		autoInstallable: true,
		missingPrereqs: [],
		manualInstructions: manual,
		command: pptrArgs,
		displayCommand: pptrDisplay
	};
}

function pickLinuxChromeStrategy(
	mgr: LinuxPkgMgr | null,
	arch: string
): LinuxChromeStrategy | null {
	// Google only publishes Linux Chrome for x86_64.
	if (arch !== 'x64') return null;

	if (mgr === 'apt') {
		// Download + install the .deb from dl.google.com. apt-get install with
		// a local deb path auto-resolves dependencies (libatk, libnss3, etc.)
		// from the distro repos. The postinst adds Google's apt source for
		// future updates.
		const cmd =
			'apt-get update && apt-get install -y curl ca-certificates && ' +
			`curl -fsSL -o /tmp/google-chrome-stable.deb ${GOOGLE_CHROME_DEB_URL} && ` +
			'apt-get install -y /tmp/google-chrome-stable.deb && ' +
			'rm -f /tmp/google-chrome-stable.deb';
		return {
			pkgMgrLabel: 'apt',
			installCommand: cmd,
			manualCommand:
				`sudo apt-get update && sudo apt-get install -y curl ca-certificates && ` +
				`curl -fsSL -o /tmp/google-chrome-stable.deb ${GOOGLE_CHROME_DEB_URL} && ` +
				`sudo apt-get install -y /tmp/google-chrome-stable.deb`,
			requiresCurl: true,
			env: { DEBIAN_FRONTEND: 'noninteractive' }
		};
	}
	if (mgr === 'dnf') {
		return {
			pkgMgrLabel: 'dnf',
			installCommand: `dnf install -y ${GOOGLE_CHROME_RPM_URL}`,
			manualCommand: `sudo dnf install -y ${GOOGLE_CHROME_RPM_URL}`
		};
	}
	if (mgr === 'zypper') {
		return {
			pkgMgrLabel: 'zypper',
			installCommand: `zypper --non-interactive --gpg-auto-import-keys install ${GOOGLE_CHROME_RPM_URL}`,
			manualCommand: `sudo zypper install ${GOOGLE_CHROME_RPM_URL}`
		};
	}
	return null;
}

/**
 * Resolve the install recipe for a tool on the current platform.
 * Result is platform- and privilege-aware: recipes that would fail
 * non-interactively are marked autoInstallable=false.
 */
export async function resolveRecipe(tool: ToolId, options: { acceptLicenses?: boolean; flutterVersion?: string; androidAvd?: AndroidAvdSelection } = {}): Promise<Recipe> {
	if (tool.startsWith('mobile-')) return resolveMobileRecipe(tool, options.acceptLicenses ?? false, options.flutterVersion, options.androidAvd);
	switch (tool) {
		case 'git': return resolveGitRecipe();
		case 'chrome': return resolveChromeRecipe();
		case 'claude':
		case 'opencode':
		case 'copilot':
		case 'codex':
		case 'qwen':
		case 'pi':
		case 'cline':
		case 'grok-build':
			return resolveEngineRecipe(tool);
	}
	throw new Error(`No install recipe for ${tool}`);
}

function resolveMobileRecipe(tool: ToolId, acceptLicenses: boolean, flutterVersion?: string, androidAvd = DEFAULT_ANDROID_AVD): Recipe {
	const script = join(import.meta.dir, '..', 'mobile-dev', 'install-cli.ts');
	const component = tool === 'mobile-flutter-version' ? 'fvm-version' : tool.slice('mobile-'.length);
	const installRoot = getMobileInstallRoot();
	const titles: Record<string, string> = {
		java: 'Java JDK 17',
		'android-cli': 'Android command-line tools',
		'android-sdk': 'Android SDK packages',
		'android-avd': getAndroidAvdLabel(androidAvd),
		fvm: 'FVM',
		'flutter-version': `Flutter ${flutterVersion ?? 'version'}`
	};
	if (tool === 'mobile-android-avd') {
		const avdName = getAndroidAvdName(androidAvd);
		if (!existingAndroidSdkManager()) {
			return { tool, autoInstallable: false, unavailableReason: 'Install Android Command-line Tools from the Android tab first.', missingPrereqs: [], manualInstructions: [] };
		}
		if (!existingAndroidAvdManager()) {
			return { tool, autoInstallable: false, unavailableReason: 'Update Android Command-line Tools from the Android tab first.', missingPrereqs: [], manualInstructions: [] };
		}
		if (!existingAndroidEmulator()) {
			return { tool, autoInstallable: false, unavailableReason: 'Install Android Emulator from the Android tab first.', missingPrereqs: [], manualInstructions: [] };
		}
		return {
			tool,
			autoInstallable: true,
			missingPrereqs: [],
			manualInstructions: [],
			command: [process.execPath, script, 'android-avd', installRoot ?? '', String(androidAvd.apiLevel), androidAvd.deviceId, ...(acceptLicenses ? ['--accept-licenses'] : [])],
			cwd: getClopenDir(),
			displayCommand: `Download system image and create ${avdName}`
		};
	}
	if (tool === 'mobile-flutter-version') {
		if (!resolveFvmBinary()) return { tool, autoInstallable: false, unavailableReason: 'Install FVM first.', missingPrereqs: [], manualInstructions: [] };
		if (!flutterVersion || !/^(?:stable|beta|dev|\d+\.\d+\.\d+(?:[-+][\w.-]+)?)$/.test(flutterVersion)) {
			return { tool, autoInstallable: false, unavailableReason: 'Enter a Flutter version or channel first.', missingPrereqs: [], manualInstructions: [] };
		}
		return {
			tool,
			autoInstallable: true,
			missingPrereqs: [],
			manualInstructions: [],
			command: [process.execPath, script, component, installRoot ?? '', flutterVersion],
			cwd: getClopenDir(),
			displayCommand: `fvm install ${flutterVersion}`
		};
	}
	if (tool === 'mobile-fvm') {
		if (resolveFvmBinary()) return { tool, autoInstallable: false, unavailableReason: 'FVM is already installed.', missingPrereqs: [], manualInstructions: [] };
		return resolveFvmInstallRecipe(script, installRoot);
	}
	if (tool === 'mobile-java') return resolveJavaInstallRecipe(script, installRoot);
	if (tool === 'mobile-android-cli') return resolveAndroidCliInstallRecipe(script, installRoot);
	if (!installRoot && tool !== 'mobile-android-sdk') {
		return { tool, autoInstallable: false, unavailableReason: 'Choose an install folder in Mobile Dev first.', missingPrereqs: [], manualInstructions: [] };
	}
	if (!installRoot && tool === 'mobile-android-sdk' && !existingAndroidPackageManager()) {
		return { tool, autoInstallable: false, unavailableReason: 'Install Android Command-line Tools or choose an install folder first.', missingPrereqs: [], manualInstructions: [] };
	}
	const targetFolder = tool === 'mobile-android-sdk' ? defaultAndroidSdkPath() ?? installRoot : installRoot;
	return {
		tool,
		autoInstallable: true,
		missingPrereqs: [],
		manualInstructions: [],
		command: [process.execPath, script, component, installRoot ?? '', ...(tool === 'mobile-android-sdk' && acceptLicenses ? ['--accept-licenses'] : [])],
		cwd: getClopenDir(),
		displayCommand: `Install ${titles[component] ?? component} in ${targetFolder}`
	};
}
