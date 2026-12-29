/**
 * Pre-stream engine readiness check.
 *
 * Before an engine streams, verify it is actually usable and, when it is not,
 * return an actionable message that routes the user to the right place:
 *   - SDK missing or version-mismatched → Settings → Agents → Install (install / update)
 *   - required account not set up        → Settings → Agents (sign in)
 *
 * SDK readiness is checked first, so a not-installed engine is fixed before an
 * account is asked for. Engines that also need an external CLI binary (Open
 * Code) are only ready once that binary resolves too — the SDK alone cannot run
 * them, and waving them through would send the user off to sign in for an engine
 * that fails at spawn.
 *
 * The message text embeds the literal "Settings → Agents → Install" / "Settings → Agents"
 * phrases; the chat error renderer
 * (`frontend/components/chat/formatters/ErrorMessage.svelte`) turns those into
 * clickable buttons that open the matching settings section.
 */

import type { EngineType } from '$shared/types/unified';
import { readEngineSdkVersion, getRequiredSdkVersion } from './sdk-loader';
import { getRequiredEngineCliSpec, resolveEngineCli } from './engine-cli';
import { installedLegacyEngineSdk, type ToolId } from './install-recipes';

/** Primary SDK package clopen imports for each engine. */
export const ENGINE_SDK: Record<EngineType, string> = {
	'claude-code': '@anthropic-ai/claude-agent-sdk',
	opencode: '@opencode/sdk',
	copilot: '@microsoft/copilot-sdk',
	codex: '@openai/codex-sdk',
	qwen: '@qwen-code/sdk',
	pi: '@earendil-works/pi-coding-agent',
	cline: '@cline/sdk',
	'grok-build': '@cursor/sdk',
};

/**
 * Engine identity in the Stack's id space. The two namespaces exist because
 * Stack also manages non-engine tools (git, chrome) and spells Claude Code
 * "claude"; `install-recipes.test.ts` guards this mapping against drift.
 */
export const TOOL_FOR_ENGINE: Record<EngineType, ToolId> = {
	'claude-code': 'claude',
	opencode: 'opencode',
	copilot: 'copilot',
	codex: 'codex',
	qwen: 'qwen',
	pi: 'pi',
	cline: 'cline',
	'grok-build': 'grok-build',
};

/**
 * Engines that require a signed-in account/credential before use. OpenCode
 * ships built-in providers and works without one, so it is exempt.
 */
const ENGINES_WITHOUT_ACCOUNT = new Set<EngineType>(['opencode']);

export interface EngineSetupIssue {
	reason: 'not-installed' | 'needs-update' | 'needs-account';
	message: string;
}

/**
 * Returns null when the engine is ready to stream, or an actionable issue.
 * @param accountId the resolved account id for this request (0 = none selected).
 */
export async function checkEngineSetup(engine: EngineType, accountId: number): Promise<EngineSetupIssue | null> {
	const sdkPkg = ENGINE_SDK[engine];
	const installed = readEngineSdkVersion(sdkPkg);
	const required = getRequiredSdkVersion(sdkPkg);

	if (installed === null) {
		const legacy = installedLegacyEngineSdk(TOOL_FOR_ENGINE[engine]);
		if (legacy) {
			return {
				reason: 'needs-update',
				message:
					`Agent "${engine}" needs an update (installed ${legacy.packageName} ${legacy.version}, required ${sdkPkg} ${required ?? 'latest'}). ` +
					`Open Settings → Agents → Install to update it before using this agent.`
			};
		}
		return {
			reason: 'not-installed',
			message: `Agent "${engine}" is not installed. Open Settings → Agents → Install to install it before using this agent.`
		};
	}
	if (required !== null && installed !== required) {
		return {
			reason: 'needs-update',
			message:
				`Agent "${engine}" needs an update (installed ${installed}, required ${required}). ` +
				`Open Settings → Agents → Install to update it before using this agent.`
		};
	}

	// A CLI the engine cannot run without is installed by the same Stack action
	// as the SDK, so a missing one is the same fix for the user: install the
	// engine. CLIs the SDK bundles and locates itself are not checked here.
	const tool = TOOL_FOR_ENGINE[engine];
	if (getRequiredEngineCliSpec(tool) && !(await resolveEngineCli(tool))) {
		return {
			reason: 'not-installed',
			message:
				`Agent "${engine}" is missing its CLI. ` +
				`Open Settings → Agents → Install to install it before using this agent.`
		};
	}

	if (!ENGINES_WITHOUT_ACCOUNT.has(engine) && accountId === 0) {
		return {
			reason: 'needs-account',
			message: `Agent "${engine}" has no account set up. Open Settings → Agents to sign in before using this agent.`
		};
	}
	return null;
}
