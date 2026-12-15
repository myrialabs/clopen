/**
 * Open Code Engine Adapter
 *
 * Wraps the in-process Open Code 2 host (./host.ts) into the AIEngine
 * interface. Every turn is a session on that one host: this file creates or
 * forks it, narrows it to the turn's Profile and permission policy, sends the
 * prompt and answers what the session asks (permissions, questions), while
 * ./turn.ts turns the host's events into EngineOutput.
 */

import type { EngineOutput, UserMessage, EngineModel } from '$shared/types/unified';
import type { AIEngine, EngineQueryOptions, StructuredGenerationOptions, SteerDelivery } from '../../types';
import type { FormInfo } from '@opencode/client';
import { fetchOpenCodeModels, resolveVariant } from './models';
import { convertSystemInitMessage, mapToolName, type TurnModel } from './message-converter';
import {
	allProjectExtras,
	ensureHost,
	markLocationBooted,
	modelLocation,
	openEventStream,
	setProjectExtras,
	syncHostConfig,
	type OpenCodeHost,
} from './host';
import { OpenCodeTurn } from './turn';
import { handleStreamError } from './error-handler';
import { syncSkills } from '$backend/skills';
import { syncEngineArtifacts, buildArtifactsPromptContext } from '$backend/engine/artifact-sync';
import { resolveProjectBridge } from '$backend/artifacts/project';
import { resolveOsPath } from '$backend/utils/paths';
import { getCleanSpawnEnv } from '$backend/utils/env';
import { artifactFilter } from '$backend/profiles';
import { buildOpenCodeInlineAgents, buildOpenCodeAgentCatalog } from '$backend/subagents';
import {
	getEnabledServerNames,
	getEnabledToolsForServer,
	getOpenCodeMcpConfig,
	getOpenCodeProfileDisabledToolIds,
	getOpenCodeProjectMcpConfig,
} from '$backend/mcp';
import { resolvePermissionsFromDb, matchesAny, isToolAllowed, type ResolvedPermissions } from '$backend/permissions';
import { buildJsonPrompt, extractJson, emptyGenerationError } from '../../structured-helpers';
import { EngineRuns } from '../run-registry';
import { RunInbox, acceptedEvents } from '../steering';
import { debug } from '$shared/utils/logger';

type PermissionRule = { action: string; resource: string; effect: 'allow' | 'deny' | 'ask' };

/**
 * Open Code 2 built-in tools a policy can block. `shell` was `bash` and
 * `subagent` was `task` in Open Code 1; rules written against those names keep
 * matching (see {@link LEGACY_TOOL_NAMES}).
 */
const BUILTIN_TOOLS = [
	'shell', 'read', 'edit', 'write', 'glob', 'grep', 'webfetch', 'websearch',
	'subagent', 'question', 'todowrite',
	'opencode_list_mcp_resources', 'opencode_read_mcp_resource'
];

const LEGACY_TOOL_NAMES: Record<string, string[]> = {
	shell: ['bash'],
	subagent: ['task'],
	edit: ['patch'],
};

/**
 * Whether a permission policy blocks an Open Code tool. Matched under the raw
 * Open Code id (`shell`), its Open Code 1 name (`bash`) and its canonical
 * `mapToolName` form (`Bash`, `mcp__server__tool`), so a rule written in any of
 * them takes effect. Deny wins; a non-empty allowlist blocks anything not
 * matched under any name.
 */
function isOpenCodeToolBlocked(permissions: ResolvedPermissions, rawTool: string): boolean {
	const names = Array.from(new Set([rawTool, ...(LEGACY_TOOL_NAMES[rawTool] ?? []), mapToolName(rawTool)].filter(Boolean)));
	if (names.some(n => matchesAny(permissions.deny, n))) return true;
	if (permissions.allow.length > 0 && !names.some(n => matchesAny(permissions.allow, n))) return true;
	return false;
}

const deny = (action: string, resource = '*'): PermissionRule => ({ action, resource, effect: 'deny' });

/**
 * The permission rules that narrow one session of the shared host to its turn.
 *
 * The host carries every connector, subagent and project contribution Clopen
 * knows (./config.ts); a denied tool is withheld from the model entirely, which
 * is what scopes a session to its Profile and enforces the permission policy —
 * including on read-only and MCP tools, which never ask for permission.
 */
async function sessionPermissions(input: {
	permissions: ResolvedPermissions;
	mcpProfileFilter?: Set<string>;
	agents: Set<string>;
	projectPath: string;
	projectMcp: string[];
}): Promise<PermissionRule[]> {
	const { permissions } = input;
	const rules: PermissionRule[] = [];

	// Built-in tools.
	for (const tool of BUILTIN_TOOLS) {
		if (isOpenCodeToolBlocked(permissions, tool)) rules.push(deny(tool));
	}

	// Internal connectors share the `clopen-mcp` bridge, so they are denied per
	// tool: the ones the Profile leaves out, and the ones the policy blocks.
	for (const id of getOpenCodeProfileDisabledToolIds(input.mcpProfileFilter)) rules.push(deny(id));
	for (const server of getEnabledServerNames()) {
		for (const canonical of getEnabledToolsForServer(server)) {
			if (!isToolAllowed(permissions, canonical)) rules.push(deny(`clopen-mcp_${canonical.split('__').pop()}`));
		}
	}

	// External connectors are an entry each: the ones the Profile leaves out
	// go whole, and `mcp__<server>__<tool>` rules map to `<server>_<tool>`.
	const installed = Object.keys(getOpenCodeMcpConfig());
	const allowed = new Set(Object.keys(getOpenCodeMcpConfig(input.mcpProfileFilter)));
	for (const namespace of installed) {
		if (namespace !== 'clopen-mcp' && !allowed.has(namespace)) rules.push(deny(`${namespace}_*`));
	}
	const internal = new Set(getEnabledServerNames());
	for (const pattern of permissions.deny) {
		const match = /^mcp__(.+?)__(.+)$/.exec(pattern);
		if (match && !internal.has(match[1])) rules.push(deny(`${match[1]}_${match[2]}`));
	}

	// Other projects' repository servers are not this session's.
	const own = new Set(input.projectMcp);
	for (const [path, extras] of allProjectExtras()) {
		if (path === input.projectPath) continue;
		for (const namespace of Object.keys(extras.mcp)) {
			if (!own.has(namespace) && !installed.includes(namespace)) rules.push(deny(`${namespace}_*`));
		}
	}

	// Subagents outside the Profile (and other projects' own).
	const configured = new Set(Object.keys(await buildOpenCodeAgentCatalog()));
	for (const [, extras] of allProjectExtras()) {
		for (const slug of Object.keys(extras.agents)) configured.add(slug);
	}
	for (const slug of configured) {
		if (!input.agents.has(slug)) rules.push(deny('subagent', slug));
	}

	return rules;
}

/** A turn's prompt as Open Code 2 takes it: one text, and the files beside it. */
function toPromptInput(prompt: UserMessage, preamble = ''): { text: string; files: Array<{ uri: string; name?: string }> } {
	const texts: string[] = preamble ? [preamble] : [];
	const files: Array<{ uri: string; name?: string }> = [];
	for (const block of prompt.content) {
		if (block.type === 'text') texts.push(block.text);
		else if (block.type === 'image') files.push({ uri: `data:${block.mediaType};base64,${block.data}` });
		else if (block.type === 'document') files.push({ uri: `data:${block.mediaType};base64,${block.data}`, ...(block.title && { name: block.title }) });
	}
	return { text: texts.join('\n\n'), files };
}

/** Ask the host to stop a session, bounded — every caller is already on its way out. */
async function interruptSession(host: OpenCodeHost, sessionId: string): Promise<void> {
	try {
		await Promise.race([
			host.sessions.interrupt({ sessionID: sessionId }),
			new Promise<void>(resolve => setTimeout(resolve, 5000))
		]);
		debug.log('engine', 'Open Code session interrupted:', sessionId);
	} catch (error) {
		debug.warn('engine', 'Failed to interrupt Open Code session (non-fatal):', error);
	}
}

// ============================================================================
// OpenCode Engine (per-project instance)
// ============================================================================

/**
 * One stream in flight on this instance. The instance is shared by every chat
 * session of a project, so anything a single stream owns lives here, never in
 * an instance field.
 */
interface OpenCodeRun {
	/** Identity of the run — the controller the caller passed to streamQuery. */
	controller: AbortController;
	sessionId: string | null;
	turn: OpenCodeTurn | null;
	/** Messages sent mid-turn (see steer). */
	inbox: RunInbox;
}

interface PendingQuestion {
	sessionId: string;
	formId: string;
	fields: FormInfo['fields'];
}

export class OpenCodeEngine implements AIEngine {
	readonly name = 'opencode' as const;
	private _isInitialized = false;
	private runs = new EngineRuns<OpenCodeRun>();
	/** Questions waiting on the user, keyed by the asking tool call. */
	private pendingQuestions = new Map<string, PendingQuestion>();

	get isInitialized(): boolean {
		return this._isInitialized;
	}

	get isActive(): boolean {
		return this.runs.isActive;
	}

	async initialize(): Promise<void> {
		if (this._isInitialized) return;
		await ensureHost();
		this._isInitialized = true;
		debug.log('engine', 'Open Code engine instance initialized (shared host)');
	}

	/** Stop this instance's runs. The host is shared and outlives it. */
	async dispose(): Promise<void> {
		await this.stopRuns(this.runs.all());
		this.pendingQuestions.clear();
		this._isInitialized = false;
		debug.log('engine', 'Open Code engine instance disposed');
	}

	async getAvailableModels(): Promise<EngineModel[]> {
		// A provider just added in Settings must be in the list it opens next.
		await syncHostConfig();
		return fetchOpenCodeModels();
	}

	async *streamQuery(options: EngineQueryOptions): AsyncGenerator<EngineOutput, void, unknown> {
		const { projectPath, prompt, resume, providerSlug, modelId, abortController } = options;
		const controller = abortController || new AbortController();
		const run: OpenCodeRun = { controller, sessionId: null, turn: null, inbox: new RunInbox() };
		this.runs.add(run);
		// Ends the event subscription when the stream ends for any reason.
		const listening = new AbortController();
		const stopListening = () => listening.abort();
		controller.signal.addEventListener('abort', stopListening, { once: true });

		try {
			// Skills go into the prompt; commands and instructions into the config dir,
			// which the host watches.
			const profileId = options.mcpContext?.profileId;
			await syncSkills('opencode', profileId);
			await syncEngineArtifacts('opencode', profileId);

			// Repository artifacts Open Code doesn't read natively (it reads AGENTS.md
			// and `.opencode` agents/commands itself; its own skill discovery is off,
			// see config.ts `NATIVE_SKILLS_OFF`, so every skill folder is bridged).
			// Project subagents and approved `.agents/mcp.json` servers join the host
			// config.
			const projectId = options.mcpContext?.projectId ?? null;
			const projectBridge = await resolveProjectBridge('opencode', resolveOsPath(projectPath), projectId);
			const projectAgents = Object.fromEntries(projectBridge.subagents.map(sub => [sub.slug, {
				description: sub.description || sub.name,
				mode: 'subagent' as const,
				prompt: sub.prompt,
				...(sub.model ? { model: sub.model } : {})
			}]));
			const projectMcp = getOpenCodeProjectMcpConfig(projectId);
			setProjectExtras(projectPath, { agents: projectAgents, mcp: projectMcp });
			await syncHostConfig();
			const host = await ensureHost();

			const mcpProfileFilter = artifactFilter(profileId, 'mcp') ?? undefined;
			const agents = new Set([...Object.keys(await buildOpenCodeInlineAgents(profileId)), ...Object.keys(projectAgents)]);
			const policy = resolvePermissionsFromDb('opencode', projectId ?? undefined, profileId);
			const permissions = await sessionPermissions({
				permissions: policy,
				mcpProfileFilter,
				agents,
				projectPath,
				projectMcp: Object.keys(projectMcp)
			});
			const variant = await resolveVariant(providerSlug, modelId, options.reasoningEffort);
			const model = { providerID: providerSlug, id: modelId, ...(variant && { variant }) };

			// Resuming forks the session, so each checkpoint gets its own branch
			// (like Claude Code's forkSession).
			let sessionId: string;
			if (resume) {
				try {
					const forked = await host.sessions.fork({ sessionID: resume });
					sessionId = forked.id;
					debug.log('engine', `Forked Open Code session: ${resume} → ${sessionId}`);
				} catch (error) {
					debug.warn('engine', 'Failed to fork Open Code session, resuming it instead:', error);
					sessionId = resume;
				}
				await host.sessions.update({ sessionID: sessionId, permissions });
				await host.sessions.switchModel({ sessionID: sessionId, model });
			} else {
				// Titled: an untitled session makes Open Code spend a model call naming it.
				const session = await host.sessions.create({ location: { directory: projectPath }, title: 'Clopen chat', model, permissions });
				sessionId = session.id;
			}
			markLocationBooted(projectPath);
			run.sessionId = sessionId;

			// Commands the agent runs see Clopen's clean environment and the git
			// identity of whoever asked for this turn — never this process's own.
			await host.sessions.environment({ sessionID: sessionId, variables: { ...getCleanSpawnEnv(), ...(options.gitIdentityEnv ?? {}) } });

			const turnModel: TurnModel = { providerId: providerSlug, modelId };
			const turn = new OpenCodeTurn(sessionId, turnModel);
			run.turn = turn;

			yield convertSystemInitMessage(sessionId, modelId);
			yield* turn.begin();

			// Listen first, then prompt, so nothing the prompt causes is missed.
			const events = await openEventStream(listening.signal);
			const preamble = buildArtifactsPromptContext('opencode', profileId, projectBridge);
			const first = toPromptInput(prompt, preamble);
			await host.sessions.prompt({ sessionID: sessionId, text: first.text, ...(first.files.length > 0 && { files: first.files }) });

			// A message sent mid-turn goes straight in as a steering message: Open
			// Code hands it to the model at its next step, or starts the session
			// again if it already went idle. Accepted once delivered.
			const deliveries = new Map<string, SteerDelivery[]>();
			const sendSteer = async () => {
				const taken = run.inbox.take();
				if (taken.length === 0) return;
				for (const delivery of taken) {
					const input = toPromptInput(delivery.prompt);
					const sent = await host.sessions.prompt({ sessionID: sessionId, text: input.text, delivery: 'steer', ...(input.files.length > 0 && { files: input.files }) });
					deliveries.set(sent.id, [delivery]);
				}
			};
			const steerNow = () => {
				void sendSteer().catch(error => debug.error('engine', 'Open Code steer failed:', error));
			};
			run.inbox.onOffer(steerNow);
			// Offered while the session was still being set up.
			if (run.inbox.hasPending) steerNow();

			for await (const event of events) {
				if (controller.signal.aborted) break;

				if (event.type === 'permission.asked' && turn.owns(event.data.sessionID)) {
					// Clopen approves what its policy allows; Open Code would otherwise wait.
					const source = event.data.source;
					const tool = (source && turn.toolName(event.data.sessionID, source.messageID, source.id)) || event.data.action;
					const blocked = isOpenCodeToolBlocked(policy, tool);
					if (blocked) debug.log('permissions', `⛔ Blocked tool "${tool}" (Clopen permission policy)`);
					host.permission.reply({ sessionID: event.data.sessionID, requestID: event.data.id, decision: blocked ? 'reject' : 'once' })
						.catch(error => debug.error('engine', 'Failed to answer an Open Code permission request:', error));
					continue;
				}

				if (event.type === 'form.created' && turn.owns(event.data.form.sessionID)) {
					const tool = (event.data.form.metadata as { kind?: string; tool?: { id?: string } } | undefined);
					if (tool?.kind === 'question' && tool.tool?.id) {
						this.pendingQuestions.set(tool.tool.id, { sessionId: event.data.form.sessionID, formId: event.data.form.id, fields: event.data.form.fields });
					}
					continue;
				}

				if (event.type === 'session.inbox.delivered' && event.data.sessionID === sessionId) {
					const delivered = deliveries.get(event.data.inboxID);
					if (delivered) {
						deliveries.delete(event.data.inboxID);
						yield* acceptedEvents(delivered);
					}
					continue;
				}

				yield* turn.handle(event);

				const outcome = turn.outcome;
				if (!outcome) continue;
				if (outcome.kind === 'failed') {
					if (outcome.giveUp) await interruptSession(host, sessionId);
					yield* turn.close();
					throw new Error(outcome.message);
				}
				if (outcome.kind === 'interrupted') {
					yield* turn.close();
					return;
				}
				yield* turn.finish();
				// A message sent meanwhile that Open Code has not taken yet starts the next turn.
				if (deliveries.size === 0 && !run.inbox.hasPending) return;
				yield* turn.next();
			}

			// The event stream ended without the turn ending — the host went away.
			if (!controller.signal.aborted) {
				throw new Error('Open Code stopped before the reply finished. Send the message again.');
			}
		} catch (error) {
			handleStreamError(error);
		} finally {
			controller.signal.removeEventListener('abort', stopListening);
			listening.abort();
			run.inbox.close();
			this.forgetRun(run);
		}
	}

	/** Hand a message sent mid-turn to the run (see streamQuery's steering). */
	async steer(owner: AbortController, delivery: SteerDelivery): Promise<boolean> {
		const [run] = this.runs.select(owner);
		return !!run && run.inbox.offer([delivery]);
	}

	/** Drop a finished run and the questions only it could answer. */
	private forgetRun(run: OpenCodeRun): void {
		this.runs.remove(run);
		for (const [callId, pending] of this.pendingQuestions) {
			if (run.turn?.owns(pending.sessionId)) this.pendingQuestions.delete(callId);
		}
	}

	async cancel(owner: AbortController): Promise<void> {
		await this.stopRuns(this.runs.select(owner));
	}

	async interrupt(owner: AbortController): Promise<void> {
		await this.stopRuns(this.runs.select(owner));
	}

	/**
	 * Stop the given runs: local processing first (the event loop ends at once),
	 * then the session on the host, which would otherwise keep calling the model.
	 */
	private async stopRuns(targets: OpenCodeRun[]): Promise<void> {
		for (const run of targets) {
			if (!run.controller.signal.aborted) run.controller.abort();
		}
		const host = await ensureHost().catch(() => null);
		for (const run of targets) {
			if (host && run.sessionId) await interruptSession(host, run.sessionId);
			this.forgetRun(run);
		}
	}

	/**
	 * Answer a pending AskUserQuestion. Open Code 2 asks through a form whose
	 * fields are the questions (the question text is the field description,
	 * the header its title); `answers` is keyed by question text.
	 */
	resolveUserAnswer(toolUseId: string, answers: Record<string, string>): boolean {
		const pending = this.pendingQuestions.get(toolUseId);
		if (pending) {
			this.pendingQuestions.delete(toolUseId);
			void this.replyToForm(pending, answers);
			return true;
		}
		// The form event was missed: look the form up on the runs' sessions.
		void this.findAndReply(toolUseId, answers);
		return true;
	}

	private async replyToForm(pending: PendingQuestion, answers: Record<string, string>): Promise<void> {
		const answer: Record<string, string | string[]> = {};
		for (const field of pending.fields) {
			if (field.type === 'external') continue;
			const value = (field.description && answers[field.description]) ?? (field.title && answers[field.title]) ?? '';
			if (!value) continue;
			answer[field.key] = field.type === 'multiselect' ? value.split(', ').filter(Boolean) : value;
		}
		try {
			const host = await ensureHost();
			await host.sessions.form.reply({ sessionID: pending.sessionId, formID: pending.formId, answer });
			debug.log('engine', `Open Code question answered (form ${pending.formId})`);
		} catch (error) {
			debug.error('engine', 'Failed to answer an Open Code question:', error);
		}
	}

	private async findAndReply(toolUseId: string, answers: Record<string, string>): Promise<void> {
		try {
			const host = await ensureHost();
			for (const run of this.runs.all()) {
				if (!run.sessionId) continue;
				const forms = await host.sessions.form.list({ sessionID: run.sessionId });
				const form = forms.find(entry => (entry.metadata as { tool?: { id?: string } } | undefined)?.tool?.id === toolUseId);
				if (form) {
					await this.replyToForm({ sessionId: form.sessionID, formId: form.id, fields: form.fields }, answers);
					return;
				}
			}
			debug.warn('engine', `No pending Open Code question for tool call ${toolUseId}`);
		} catch (error) {
			debug.error('engine', 'Failed to find a pending Open Code question:', error);
		}
	}

	/**
	 * One-shot structured JSON generation: a throwaway session for the model,
	 * one `generate` call (no tools, nothing kept in its history), then the
	 * session is removed so background callers leave nothing behind.
	 */
	async generateStructured<T = unknown>(options: StructuredGenerationOptions): Promise<T> {
		const { prompt, providerSlug, modelId, schema, abortController } = options;
		const host = await ensureHost();
		await syncHostConfig();

		const session = await host.sessions.create({
			location: modelLocation(),
			title: 'Clopen structured generation',
			...(providerSlug && modelId ? { model: { providerID: providerSlug, id: modelId } } : {}),
			permissions: [deny('*')]
		});
		debug.log('engine', `[OC structured] session ${session.id}, provider=${providerSlug}, model=${modelId}`);

		try {
			const result = await host.sessions.generate(
				{ sessionID: session.id, prompt: buildJsonPrompt(prompt, schema) },
				abortController ? { signal: abortController.signal } : undefined
			);
			if (!result.text?.trim()) throw emptyGenerationError('OpenCode', 'no text in the response');
			debug.log('engine', `[OC structured] Raw text: ${result.text.slice(0, 200)}`);
			return extractJson<T>(result.text);
		} finally {
			host.sessions.remove({ sessionID: session.id }).catch(error => debug.warn('engine', 'Could not remove the structured generation session:', error));
		}
	}
}
