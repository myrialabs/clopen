/**
 * Skills, subagents and MCP servers — what the user can tell the engine to use.
 *
 * An engine is told about the skills, subagents and servers it may use and
 * decides for itself when one fits; it does not always pick the one the user
 * had in mind. Mentioning one makes it part of the request, and several can be
 * mentioned in one message.
 *
 * A skill or a subagent is mentioned by reference, like a project file: the
 * engine is pointed at its instructions where they live — Clopen's store, or
 * the repository — so a skill's `scripts/` and `references/` stay beside it.
 * Any skill the stream may use can be mentioned, whatever its triggers:
 * `auto` only decides whether the model may reach for it on its own. An MCP
 * server is a snapshot of the tools it offers.
 */

import { existsSync } from 'fs';
import { relative, sep } from 'path';
import type { MentionCandidate } from '$shared/types/mentions';
import { artifactReferenceDocument, buildContextDocument } from '$shared/utils/context-document';
import { mcpServerQueries, skillQueries, subagentQueries } from '$backend/database/queries';
import { artifactFilter } from '$backend/profiles';
import { scanProjectItems, type ProjectItem } from '$backend/artifacts/project';
import { getSkillMdPath } from '$backend/skills/store';
import { getSubagentPath } from '$backend/subagents/store';
import { getValidAccessToken, listExternalServerTools, parseToolOverrides, serverMetadata } from '$backend/mcp';
import { isToolExposed } from '$backend/mcp/external/tools';
import { rank, wants, within } from '../shared';
import { refString, type MentionContext, type MentionSource } from '../types';

const SKILLS = 'skills';
const SUBAGENTS = 'subagents';
const MCP = 'mcp-servers';

/** How long a repository's skills and subagents are reused between keystrokes. */
const SCAN_TTL_MS = 5000;
/** Listing a remote server's tools waits this long before the snapshot goes without them. */
const TOOLS_BUDGET_MS = 8000;

interface Artifact {
	scope: 'global' | 'project';
	slug: string;
	name: string;
	description: string;
	/** Instructions file: absolute in Clopen's store, relative to the workspace in a repository. */
	path: string;
}

const scans = new Map<string, { at: number; items: Promise<ProjectItem[]> }>();

/** A repository's own skills or subagents, without the copies another location overrides. */
function projectItems(root: string, kind: 'skill' | 'subagent'): Promise<ProjectItem[]> {
	const key = `${kind}:${root}`;
	const hit = scans.get(key);
	if (hit && Date.now() - hit.at < SCAN_TTL_MS) return hit.items;
	const items = scanProjectItems(root, kind)
		.then((found) => found.filter((item) => !item.shadowedBy))
		.catch(() => []);
	scans.set(key, { at: Date.now(), items });
	return items;
}

function workspacePath(root: string, absolute: string): string {
	return relative(root, absolute).split(sep).join('/');
}

/** The rows a profile allows: exactly its set when it names any, the enabled ones otherwise. */
function allowed<T extends { slug: string }>(profileId: number | null, type: 'skill' | 'subagent' | 'mcp', all: () => T[], enabled: () => T[]): T[] {
	const filter = artifactFilter(profileId, type);
	return filter ? all().filter((row) => filter.has(row.slug)) : enabled();
}

async function skills(ctx: MentionContext): Promise<Artifact[]> {
	const installed = allowed(ctx.profileId, 'skill', () => skillQueries.getAll(), () => skillQueries.getEnabled()).map((row): Artifact => ({
		scope: 'global',
		slug: row.slug,
		name: row.name,
		description: row.description,
		path: getSkillMdPath(row.slug)
	}));
	const carried = (await projectItems(ctx.root, 'skill')).map((item): Artifact => ({
		scope: 'project',
		slug: item.slug,
		name: item.name,
		description: item.description,
		path: workspacePath(ctx.root, item.entryFile)
	}));
	return [...carried, ...installed];
}

async function subagents(ctx: MentionContext): Promise<Artifact[]> {
	const installed = allowed(ctx.profileId, 'subagent', () => subagentQueries.getAll(), () => subagentQueries.getEnabled()).map((row): Artifact => ({
		scope: 'global',
		slug: row.slug,
		name: row.name,
		description: row.description,
		path: getSubagentPath(row.slug)
	}));
	const carried = (await projectItems(ctx.root, 'subagent')).map((item): Artifact => ({
		scope: 'project',
		slug: item.slug,
		name: item.name,
		description: item.description,
		path: workspacePath(ctx.root, item.entryFile)
	}));
	return [...carried, ...installed];
}

function servers(ctx: MentionContext) {
	return allowed(ctx.profileId, 'mcp', () => mcpServerQueries.getAll(), () => mcpServerQueries.getEnabled());
}

function artifactRow(kind: 'skill' | 'subagent', artifact: Artifact): MentionCandidate {
	const where = artifact.scope === 'project' ? 'This repository' : 'Installed';
	return {
		key: `${kind}:${artifact.scope}:${artifact.slug}`,
		kind,
		group: kind === 'skill' ? 'Skills' : 'Subagents',
		label: artifact.name,
		detail: artifact.description ? `${where} · ${artifact.description}` : where,
		icon: kind === 'skill' ? 'lucide:wand-sparkles' : 'lucide:bot',
		ref: { scope: artifact.scope, slug: artifact.slug }
	};
}

function serverRow(row: ReturnType<typeof servers>[number]): MentionCandidate {
	const builtIn = row.source === 'internal';
	return {
		key: `mcp-server:${row.slug}`,
		kind: 'mcp-server',
		group: 'MCP servers',
		label: row.name,
		detail: [builtIn ? 'Built in' : row.transport, row.description].filter(Boolean).join(' · '),
		icon: 'lucide:plug',
		ref: { slug: row.slug }
	};
}

function artifactTexts(artifact: Artifact): string[] {
	return [artifact.name, artifact.slug, artifact.description];
}

/** The tools a server offers, as `name — description` lines; null when they could not be listed. */
async function serverTools(row: ReturnType<typeof servers>[number]): Promise<string[] | null> {
	if (row.source === 'internal') {
		const meta = (serverMetadata as Record<string, { toolDefs: Record<string, { description: string }> } | undefined>)[row.slug];
		if (!meta) return null;
		return Object.entries(meta.toolDefs).map(([name, def]) => `- \`${name}\` — ${firstLine(def.description)}`);
	}
	const listing = (async () => {
		if (row.oauth) await getValidAccessToken(row.id);
		const overrides = parseToolOverrides(row.tool_overrides);
		const tools = (await listExternalServerTools(row.slug)).filter((tool) => isToolExposed(overrides, tool.name));
		return tools.map((tool) => `- \`${tool.name}\`${tool.description ? ` — ${firstLine(tool.description)}` : ''}`);
	})().catch(() => null);
	return within(listing, TOOLS_BUDGET_MS, null);
}

function firstLine(text: string): string {
	return text.trim().split('\n')[0].slice(0, 240);
}

export const artifactsSource: MentionSource = {
	kinds: ['skill', 'subagent', 'mcp-server'],

	async categories(ctx) {
		const [skillList, subagentList] = await Promise.all([skills(ctx), subagents(ctx)]);
		const serverList = servers(ctx);
		const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'} — tell the engine to use them`;
		return [
			...(skillList.length ? [{ id: SKILLS, label: 'Skills', detail: count(skillList.length, 'skill'), icon: 'lucide:wand-sparkles' as const, group: 'Agent' }] : []),
			...(subagentList.length ? [{ id: SUBAGENTS, label: 'Subagents', detail: count(subagentList.length, 'subagent'), icon: 'lucide:bot' as const, group: 'Agent' }] : []),
			...(serverList.length ? [{ id: MCP, label: 'MCP servers', detail: count(serverList.length, 'server'), icon: 'lucide:plug' as const, group: 'Agent' }] : [])
		];
	},

	async list(ctx, request) {
		const query = request.query;
		if (wants(request.category, SKILLS) === 'own') {
			return rank(await skills(ctx), query, artifactTexts, request.limit).map((artifact) => artifactRow('skill', artifact));
		}
		if (wants(request.category, SUBAGENTS) === 'own') {
			return rank(await subagents(ctx), query, artifactTexts, request.limit).map((artifact) => artifactRow('subagent', artifact));
		}
		if (wants(request.category, MCP) === 'own') {
			return rank(servers(ctx), query, (row) => [row.name, row.slug, row.description], request.limit).map(serverRow);
		}
		if (request.category || !query.trim()) return [];
		// At the root, only what was typed for — by name.
		const [skillList, subagentList] = await Promise.all([skills(ctx), subagents(ctx)]);
		return [
			...rank(skillList, query, (artifact) => [artifact.name, artifact.slug], 4).map((artifact) => artifactRow('skill', artifact)),
			...rank(subagentList, query, (artifact) => [artifact.name, artifact.slug], 2).map((artifact) => artifactRow('subagent', artifact)),
			...rank(servers(ctx), query, (row) => [row.name, row.slug], 2).map(serverRow)
		];
	},

	async capture(ctx, kind, ref) {
		const slug = refString(ref, 'slug');

		if (kind === 'skill' || kind === 'subagent') {
			const scope = refString(ref, 'scope');
			const list = kind === 'skill' ? await skills(ctx) : await subagents(ctx);
			const artifact = list.find((entry) => entry.scope === scope && entry.slug === slug);
			if (!artifact) throw new Error(`That ${kind} is not available to this chat`);
			if (artifact.scope === 'global' && !existsSync(artifact.path)) throw new Error(`The ${kind}'s instructions are missing on disk`);
			return {
				documents: [artifactReferenceDocument({
					kind,
					label: artifact.name,
					detail: artifact.scope === 'project' ? 'From this repository' : 'Installed in Clopen',
					path: artifact.path
				})]
			};
		}

		const row = servers(ctx).find((entry) => entry.slug === slug);
		if (!row) throw new Error('That MCP server is not available to this chat');
		const tools = await serverTools(row);
		return {
			documents: [buildContextDocument({
				kind: 'mcp-server',
				label: row.name,
				detail: tools ? `${tools.length} tools` : undefined,
				facts: [
					['Server', row.slug],
					['Transport', row.source === 'internal' ? 'built in' : row.transport],
					['About', row.description]
				],
				sections: [
					{ body: `The user wants this request done with the tools of the MCP server "${row.name}" (\`${row.slug}\`). Use them for it rather than another way of doing the same thing. Their names may carry a prefix, such as \`mcp__${row.slug}__\`.` },
					{ title: 'Tools', body: tools?.join('\n') || 'The server did not list its tools when it was mentioned; use the ones it offers.' }
				]
			})]
		};
	}
};
