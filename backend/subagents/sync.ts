/**
 * Engine sync for Subagents — a thin adapter over the shared artifact framework.
 * Enabled subagents are mirrored as `<slug>.md` into each engine's native agents
 * dir (Claude: `.../agents/`) or listed in a synthetic preamble for engines with
 * no native subagent concept (best-effort/unverified).
 *
 * Never throws — a stream never breaks because subagents couldn't sync.
 */

import { subagentQueries } from '$backend/database/queries';
import { debug } from '$shared/utils/logger';
import { materializeArtifacts, resolveArtifact, isPromptScopedEngine, canDelegateSubagents, parseDoc, serializeDoc, parseEngineMap, artifactEngineToType, ARTIFACT_ENGINES, type ManagedArtifact, type ArtifactEngine } from '$backend/artifacts';
import { artifactFilter } from '$backend/profiles';
import { readSubagentMd } from './store';

/**
 * Shape a subagent document for the engine's native format, injecting that
 * engine's own model/tool override (both are per-engine; the canonical `.md`
 * carries neither).
 *   - Claude reads a comma-list `tools` and a `model` in frontmatter.
 *   - OpenCode agents need `mode: subagent` and express `tools` as a map (not the
 *     Claude comma-list); we emit description + mode + model and drop `tools`
 *     rather than mistranslate the allowlist. See https://opencode.ai/docs/agents.
 *   - Other engines fall back to a synthetic preamble that ignores the document.
 */
function documentForEngine(engine: ArtifactEngine, raw: string, model?: string, tools?: string): string {
	const { frontmatter, body } = parseDoc(raw);
	if (engine === 'opencode') {
		const fm: Record<string, string> = { mode: 'subagent' };
		if (frontmatter.description) fm.description = frontmatter.description;
		if (model) fm.model = model;
		return serializeDoc({ frontmatter: fm, body }, ['description', 'mode', 'model']);
	}
	// Claude (and the default): re-serialize with the injected model/tools.
	const fm: Record<string, string> = { name: frontmatter.name };
	if (frontmatter.description) fm.description = frontmatter.description;
	if (tools) fm.tools = tools;
	if (model) fm.model = model;
	return serializeDoc({ frontmatter: fm, body }, ['name', 'description', 'tools', 'model']);
}

function buildSubagentsPreamble(items: ManagedArtifact[]): string {
	if (items.length === 0) return '';
	const lines = ['# Available Subagents', '', 'Specialized agent definitions you can delegate matching tasks to:', ''];
	for (const s of items) lines.push(`- **${s.name}** (${s.slug}) — ${s.description}`);
	return lines.join('\n');
}

/** The subagents active for a stream, narrowed by the active Profile (metadata only). */
function resolveEnabledSubagentsMeta(profileId?: number): ManagedArtifact[] {
	const filter = artifactFilter(profileId, 'subagent');
	return (filter ? subagentQueries.getAll() : subagentQueries.getEnabled())
		.filter(r => !filter || filter.has(r.slug))
		.map(r => ({ slug: r.slug, name: r.name, description: r.description }));
}

/**
 * The profile-scoped subagents preamble for PER-SESSION injection into a
 * prompt-scoped engine's prompt. Returns '' when none apply. Advisory: it steers
 * which subagents the model delegates to, on top of whatever the engine's own
 * (possibly stale/shared) agent registry exposes.
 *
 * Engines with no way to delegate (Codex, Copilot, Qwen) are told nothing. They
 * used to receive the same "you can delegate matching tasks to these" preamble
 * as engines that can, which described a capability they do not have — the model
 * could only respond by inventing the delegation or ignoring the block.
 */
export function buildSubagentsPromptContext(engine: ArtifactEngine, profileId?: number): string {
	if (!canDelegateSubagents(engine)) return '';
	return buildSubagentsPreamble(resolveEnabledSubagentsMeta(profileId));
}

/** One inline Open Code agent definition (an `AgentConfig` in its config content). */
export interface OpenCodeInlineAgent {
	description?: string;
	mode: 'subagent';
	prompt: string;
	model?: string;
}

/**
 * Subagent rows as INLINE Open Code agent definitions, keyed by slug.
 *
 * Open Code 2 runs as one in-process host whose agent registry is read from its
 * config, so every Profile shares it: the host is given every subagent Clopen
 * knows ({@link buildOpenCodeAgentCatalog}), and each session is narrowed to its
 * Profile's set by permission rules. {@link buildOpenCodeInlineAgents} is that
 * set — the enabled subagents narrowed by the active Profile (a referenced
 * subagent counts even if globally disabled — same presence-per-type rule as
 * everywhere else).
 */
async function toOpenCodeAgents(rows: ReturnType<typeof subagentQueries.getAll>): Promise<Record<string, OpenCodeInlineAgent>> {
	const out: Record<string, OpenCodeInlineAgent> = {};
	for (const row of rows) {
		const raw = await readSubagentMd(row.slug);
		if (raw == null) continue;
		const { frontmatter, body } = parseDoc(raw);
		const model = parseEngineMap(row.model_by_engine).opencode;
		out[row.slug] = {
			description: frontmatter.description || row.description,
			mode: 'subagent',
			prompt: body,
			...(model ? { model } : {})
		};
	}
	return out;
}

export async function buildOpenCodeInlineAgents(profileId?: number): Promise<Record<string, OpenCodeInlineAgent>> {
	const filter = artifactFilter(profileId, 'subagent');
	return toOpenCodeAgents((filter ? subagentQueries.getAll() : subagentQueries.getEnabled())
		.filter(r => !filter || filter.has(r.slug)));
}

/** Every subagent, enabled or not — what the shared Open Code host is configured with. */
export async function buildOpenCodeAgentCatalog(): Promise<Record<string, OpenCodeInlineAgent>> {
	return toOpenCodeAgents(subagentQueries.getAll());
}

export async function syncSubagents(engine: ArtifactEngine, profileId?: number): Promise<void> {
	try {
		// Deliver subagents OUT-OF-BAND (not via the shared engine dir/block) when:
		//   - the target is SYNTHETIC on a prompt-scoped engine (Codex/Copilot) →
		//     injected into the prompt as a preamble; OR
		//   - the engine is OpenCode → its host is configured with the agents
		//     INLINE and each session narrowed by permission rules (one host
		//     serves every Profile, so a shared dir can't scope it).
		// In both cases materialize an EMPTY set so any stale dir/block is stripped.
		// Claude keeps its native filtered files; Qwen (per-query) keeps its preamble.
		const synthetic = resolveArtifact('subagent', { engine, scope: 'global' }).format === 'preamble-region';
		// An engine that cannot delegate gets an empty set too: no files, no block,
		// no advertisement anywhere (see {@link buildSubagentsPromptContext}).
		const viaPrompt = (synthetic && isPromptScopedEngine(engine)) || engine === 'opencode' || !canDelegateSubagents(engine);
		const filter = artifactFilter(profileId, 'subagent');
		// A profile activates the subagents it references even if globally disabled;
		// with no profile filter, only the enabled set applies (unchanged).
		const rows = viaPrompt ? [] : (filter ? subagentQueries.getAll() : subagentQueries.getEnabled())
			.filter(r => !filter || filter.has(r.slug));
		const engineType = artifactEngineToType(engine);
		const enabled: ManagedArtifact[] = [];
		for (const row of rows) {
			const raw = await readSubagentMd(row.slug);
			if (raw == null) continue;
			const model = parseEngineMap(row.model_by_engine)[engineType];
			const tools = parseEngineMap(row.tools_by_engine)[engineType];
			enabled.push({ slug: row.slug, name: row.name, description: row.description, document: documentForEngine(engine, raw, model, tools) });
		}
		const managedSlugs = subagentQueries.getAll().map(r => r.slug);
		await materializeArtifacts('subagent', { engine, scope: 'global' }, {
			enabled,
			managedSlugs,
			buildPreamble: buildSubagentsPreamble
		});
		debug.log('subagents', `🤖 Synced ${enabled.length} subagent(s) → ${engine}`);
	} catch (error) {
		debug.warn('subagents', `⚠️ Subagent sync for ${engine} failed (continuing without):`, error);
	}
}

export async function syncSubagentsAllEngines(): Promise<void> {
	await Promise.all(ARTIFACT_ENGINES.map(engine => syncSubagents(engine)));
}
