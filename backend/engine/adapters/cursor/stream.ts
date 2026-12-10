/**
 * Cursor Engine Adapter
 *
 * Wraps `@cursor/sdk` into the AIEngine interface. Key choices:
 *
 *   1. **Local agents.** `Agent.create({ local: { cwd, store } })` runs the coding
 *      agent in-process against the project workspace. Cloud agents (Cursor VMs +
 *      GitHub repos) don't fit Clopen's local-project workflow and can't take the
 *      in-process custom tools we need, so they're not used.
 *   2. **Native async-generator stream.** `agent.send()` returns a `Run` whose
 *      `run.stream()` is already an `AsyncGenerator<SDKMessage>` — no subscribe
 *      bridge (unlike Cline/Pi). The message-converter maps each event.
 *   3. **Single-account, API-key auth.** One `CURSOR_API_KEY` per account, passed
 *      to `Agent.create({ apiKey })`; multi-account is a pure DB `is_active` swap.
 *   4. **Isolated JSONL store + fork-on-resume.** State lives in Clopen's isolated
 *      engine dir via a `JsonlLocalAgentStore` (never `~/.cursor`); every resume
 *      forks by copying the parent agent's checkpoints (README §10.10 / §10.19).
 *
 * MCP servers ride Cursor's native `mcpServers` config (the shared `clopen-mcp`
 * bridge). AskUserQuestion is bridged as an in-process custom tool. Subagents map
 * to Cursor's native `agents` config.
 */

import type { SDKAgent, Run, SDKUserMessage, SDKImage, AgentDefinition, SDKCustomTool, ModelSelection } from '@cursor/sdk';
import type { EngineOutput, EngineModel, MessageEngine, UserMessage } from '$shared/types/unified';
import type { AIEngine, EngineQueryOptions, StructuredGenerationOptions, SteerDelivery } from '../../types';
import { resolveOsPath } from '$backend/utils/paths';
import { loadEngineSdk } from '$backend/engine/sdk-loader';
import { debug } from '$shared/utils/logger';
import { engineQueries } from '$backend/database/queries/engine-queries';
import { syncSkills } from '$backend/skills';
import { syncEngineArtifacts, buildArtifactsPromptContext } from '$backend/engine/artifact-sync';
import { resolveProjectBridge, type ProjectBridge } from '$backend/artifacts/project';
import { artifactFilter } from '$backend/profiles';
import { resolvePermissionsFromDb, excludedBuiltinTools } from '$backend/permissions';
import { getCursorMcpConfig } from '../../../mcp';
import { subagentQueries } from '$backend/database/queries';
import { readSubagentMd } from '$backend/subagents/store';
import { buildJsonPrompt, extractJson, emptyGenerationError } from '../../structured-helpers';
import { EngineRuns } from '../run-registry';
import { RunInbox, restartingRuns } from '../steering';
import { getActiveCursorAccount, resolveCursorApiKey } from './credential';
import { getCursorStore } from './environment';
import { forkCursorAgent } from './session-fork';
import { fetchCursorModels } from './models';
import { createAskUserQuestionTool, formatAnswers, type PendingAsk } from './ask-question-tool';
import { createCursorMessageConverter, CursorRunFailedError } from './message-converter';
import { handleStreamError } from './error-handler';

/** Strip YAML frontmatter from a subagent markdown doc, leaving the instructions. */
function stripFrontmatter(md: string): string {
	const match = md.match(/^---\n[\s\S]*?\n---\n?/);
	return (match ? md.slice(match[0].length) : md).trim();
}

/**
 * Minimal pushable queue merging Cursor's pull stream (`run.stream()`) with the
 * push emissions of the in-process AskUserQuestion custom tool into one ordered
 * async generator. The ask tool fires from inside the SDK's tool executor (a
 * separate async flow from the stream loop), so a plain `for await` can't carry
 * its emission — the queue is the merge point.
 */
class EventQueue<T> {
	private buffer: T[] = [];
	private wake: (() => void) | null = null;
	private done = false;
	private error: unknown = null;

	push(value: T): void { this.buffer.push(value); this.signal(); }
	close(): void { this.done = true; this.signal(); }
	fail(error: unknown): void { this.error = error; this.done = true; this.signal(); }

	private signal(): void {
		const wake = this.wake;
		this.wake = null;
		wake?.();
	}

	async *drain(): AsyncGenerator<T, void, unknown> {
		while (true) {
			while (this.buffer.length) yield this.buffer.shift() as T;
			if (this.error) throw this.error;
			if (this.done) return;
			await new Promise<void>((resolve) => { this.wake = resolve; });
		}
	}
}

/**
 * Build a Cursor `ModelSelection` from the base model id and the chosen
 * reasoning token. The token encodes the model-parameter id as
 * `"<paramId>::<value>"` (see cursor/models.ts). A plain id (no `::`) or an
 * empty token yields the bare model with no params.
 */
function buildCursorModelSelection(modelId: string, reasoningEffort?: string): ModelSelection {
	if (!reasoningEffort || !reasoningEffort.includes('::')) return { id: modelId };
	const sep = reasoningEffort.indexOf('::');
	const paramId = reasoningEffort.slice(0, sep);
	const value = reasoningEffort.slice(sep + 2);
	if (!paramId || !value) return { id: modelId };
	return { id: modelId, params: [{ id: paramId, value }] };
}

/**
 * One stream in flight on this instance. This engine instance is shared by every
 * chat session of a project, so the run and agent belong here, not in instance
 * fields — those would hold only the most recently started stream, and
 * cancelling any chat would then cancel another chat's Cursor run.
 */
interface CursorRunState {
	/** Identity of the run — the controller the caller passed to streamQuery. */
	controller: AbortController;
	run: Run | null;
	agent: SDKAgent | null;
	/** Messages sent mid-turn (see steer). */
	inbox: RunInbox;
}

export class CursorEngine implements AIEngine {
	readonly name = 'cursor' as const;
	private _isInitialized = false;
	private runs = new EngineRuns<CursorRunState>();
	/** Parked AskUserQuestion callbacks → the run that asked. */
	private pendingAsks = new Map<string, PendingAsk & { owner: CursorRunState }>();

	get isInitialized(): boolean { return this._isInitialized; }
	get isActive(): boolean { return this.runs.isActive; }

	async initialize(): Promise<void> {
		if (this._isInitialized) return;
		this._isInitialized = true;
		debug.log('engine', '✅ Cursor engine initialized');
	}

	async dispose(): Promise<void> {
		await this.stopRuns(this.runs.all());
		this.pendingAsks.clear();
		this._isInitialized = false;
	}

	async getAvailableModels(): Promise<EngineModel[]> {
		return fetchCursorModels();
	}

	/**
	 * Build the `agents` config from Clopen's enabled subagents plus the
	 * repository's own (Cursor-native). Clopen runs Cursor with its project
	 * setting source off, so repo subagents only arrive this way; an installed
	 * subagent wins a slug clash.
	 */
	private async buildAgents(project: ProjectBridge): Promise<Record<string, AgentDefinition> | undefined> {
		const agents: Record<string, AgentDefinition> = {};
		for (const s of subagentQueries.getEnabled()) {
			const md = (await readSubagentMd(s.slug)) ?? '';
			const prompt = stripFrontmatter(md) || `You are the ${s.name} subagent. ${s.description}`;
			agents[s.slug] = { description: s.description || s.name, prompt, model: 'inherit' };
		}
		for (const s of project.subagents) {
			if (agents[s.slug]) continue;
			agents[s.slug] = { description: s.description || s.name, prompt: s.prompt, model: 'inherit' };
		}
		return Object.keys(agents).length > 0 ? agents : undefined;
	}

	async *streamQuery(options: EngineQueryOptions): AsyncGenerator<EngineOutput, void, unknown> {
		const { projectPath, prompt, resume, modelId, reasoningEffort, abortController, accountId } = options;
		debug.log('chat', 'Cursor - Stream Query', { modelId, resume });

		// Cursor selects reasoning via a per-model parameter. The catalog encodes
		// the chosen level as `"<paramId>::<value>"` (see cursor/models.ts); rebuild
		// the `ModelSelection.params` entry here. Absent/malformed → base model.
		const modelSelection = buildCursorModelSelection(modelId, reasoningEffort);

		// ── Resolve account + API key ──
		const account = (accountId != null ? engineQueries.getAccount(accountId) : null) ?? getActiveCursorAccount();
		if (!account) {
			throw new Error('Cursor is not configured. Add an API key in Settings → Engines → Cursor.');
		}
		const apiKey = resolveCursorApiKey(account);

		const controller = abortController || new AbortController();
		const runState: CursorRunState = { controller, run: null, agent: null, inbox: new RunInbox() };
		this.runs.add(runState);
		const resolvedProjectPath = resolveOsPath(projectPath);

		// ── Active Profile scoping + artifact materialization ──
		const profileId = options.mcpContext?.profileId;
		const mcpProfileFilter = artifactFilter(profileId, 'mcp') ?? undefined;
		await syncSkills('cursor', profileId);
		await syncEngineArtifacts('cursor', profileId);
		// Cursor's own repo scan is gated on `settingSources`, which Clopen leaves
		// off — so every project artifact reaches it through Clopen.
		const projectBridge = await resolveProjectBridge('cursor', resolvedProjectPath, options.mcpContext?.projectId);

		// ── Permissions → disallowedTools ──
		// Cursor exposes no per-call permission hook, but `AgentOptions` takes a
		// `disallowedTools` list that is applied before the toolset is offered to
		// the model — strictly stronger than a hook, since a blocked tool is never
		// even visible. Names must come from the SDK's own vocabulary (see
		// ENGINE_BUILTIN_TOOLS.cursor); an unknown one throws at Agent.create.
		// Not persisted on the agent, so it is passed to BOTH create and resume.
		const permissions = resolvePermissionsFromDb('cursor', options.mcpContext?.projectId, profileId);
		const disallowedTools = excludedBuiltinTools(permissions, 'cursor');
		if (disallowedTools.length > 0) {
			debug.log('engine', `Cursor permissions: withholding ${disallowedTools.length} tool(s) — ${disallowedTools.join(', ')}`);
		}
		const toolPolicy = disallowedTools.length > 0 ? { disallowedTools } : {};

		// ── Output queue merging the pull stream with the ask tool's push emissions ──
		// One per run (see runTurn); the ask tool pushes into the current one.
		const queueHolder: { queue: EventQueue<EngineOutput> | null } = { queue: null };
		const converterHolder: { current: ReturnType<typeof createCursorMessageConverter> | null } = { current: null };

		// ── Tools: AskUserQuestion (in-process custom tool) + MCP (native config) ──
		const askTool: SDKCustomTool = createAskUserQuestionTool({
			register: (id, entry) => this.pendingAsks.set(id, { ...entry, owner: runState }),
			unregister: (id) => this.pendingAsks.delete(id),
			// Emit the tool_use with the COMPLETE questions from execute's args.
			emit: (id, questions) => {
				const c = converterHolder.current;
				if (c) for (const out of c.emitAskUserQuestion(id, questions)) queueHolder.queue?.push(out);
			},
		});
		const customTools: Record<string, SDKCustomTool> = { AskUserQuestion: askTool };
		const mcpServers = getCursorMcpConfig(mcpProfileFilter, options.mcpContext);
		const agents = await this.buildAgents(projectBridge);

		const { Agent } = await loadEngineSdk<typeof import('@cursor/sdk')>('cursor', '@cursor/sdk');
		const store = await getCursorStore(projectPath);
		const engineMeta: MessageEngine = {
			type: 'cursor',
			provider: 'cursor',
			model: { id: modelId, name: modelId },
			account: { id: account.id, name: account.name },
		};

		// ── Resume / fork (branch-aware) ──
		// `resume` is the parent agent id. We ALWAYS fork (copy the parent's
		// checkpoints under a fresh agent id) so sibling branches stay isolated.
		let forkedAgentId: string | undefined;
		if (resume) {
			try {
				forkedAgentId = await forkCursorAgent(store, resume);
			} catch (error) {
				debug.warn('engine', `Cursor fork failed (${error instanceof Error ? error.message : String(error)}), starting fresh`);
			}
		}

		const localOptions = { cwd: resolvedProjectPath, store, customTools };
		let agent: SDKAgent;
		try {
			agent = forkedAgentId
				? await Agent.resume(forkedAgentId, {
					apiKey,
					model: { id: modelId },
					local: localOptions,
					...toolPolicy,
					...(Object.keys(mcpServers).length ? { mcpServers } : {}),
					...(agents ? { agents } : {}),
				})
				: await Agent.create({
					apiKey,
					model: { id: modelId },
					local: localOptions,
					...toolPolicy,
					...(Object.keys(mcpServers).length ? { mcpServers } : {}),
					...(agents ? { agents } : {}),
				});
		} catch (error) {
			this.runs.remove(runState);
			handleStreamError(error);
			return;
		}
		runState.agent = agent;
		const sessionId = agent.agentId;

		const converter = createCursorMessageConverter({ engine: engineMeta, sessionId });
		converterHolder.current = converter;

		// Build a user turn (text + image attachments).
		//
		// The artifact context rides the user message, as on every prompt-scoped
		// engine. `systemPrompt` (1.0.37+) is not used: it replaces Cursor's whole
		// harness prompt, is server-gated (`InvalidArgument` without access) and
		// must be re-passed on every resume — revisit if it becomes additive and
		// generally available. It is rebuilt per turn on purpose: the active Profile
		// can change mid-session, and a stale advertisement is worse than a repeated one.
		const artifacts = buildArtifactsPromptContext('cursor', profileId, projectBridge);
		const toCursorMessage = (turnPrompt: UserMessage, withArtifacts: boolean): SDKUserMessage => {
			const promptText = turnPrompt.content.filter(b => b.type === 'text').map(b => (b.type === 'text' ? b.text : '')).join('\n');
			const text = withArtifacts && artifacts ? `${artifacts}\n\n${promptText}` : promptText;
			const images: SDKImage[] = [];
			for (const b of turnPrompt.content) {
				if (b.type === 'image') images.push({ data: b.data, mimeType: b.mediaType });
			}
			return { text, ...(images.length ? { images } : {}) };
		};

		// One Cursor run per message. A message sent mid-turn cancels the run at
		// a step boundary and sends to the same agent — its store holds every
		// finished step — so every message goes alike, attachments included
		// (`run.steer` takes text only, and may turn a message away).
		//
		// Cursor's `run.stream()` yields each text/thinking chunk as its own
		// SDKMessage; the converter streams every chunk live as a transient
		// stream_event AND accumulates it, flushing ONE consolidated reasoning /
		// assistant message per block. The pull stream + the ask tool's push
		// emissions are merged through the queue.
		const runTurn = async function* (turnPrompt: UserMessage, signal: AbortSignal): AsyncGenerator<EngineOutput, void, unknown> {
			const queue = new EventQueue<EngineOutput>();
			queueHolder.queue = queue;
			const run = await agent.send(toCursorMessage(turnPrompt, turnPrompt === prompt), {
				model: modelSelection,
				// Sub-agent (Task) steps aren't in `run.stream()` — they ride
				// `tool-call-delta.taskUpdate` here. Stream each completed sub-agent
				// tool call live as a child of the Agent block (parent.toolUseId).
				onDelta: ({ update }) => {
					const u = update as { type?: string; callId?: string; taskUpdate?: unknown };
					if (u.type === 'tool-call-delta' && u.taskUpdate && u.callId) {
						const c = converterHolder.current;
						if (c) for (const out of c.emitSubagentActivity(u.callId, u.taskUpdate)) queue.push(out);
					}
				},
			});
			runState.run = run;

			// Abort wiring: cancelling the stream (or a message mid-turn) cancels the run.
			const onAbort = () => { run.cancel().catch(() => { /* already terminal */ }); };
			signal.addEventListener('abort', onAbort, { once: true });
			if (signal.aborted) onAbort();

			// Drive the pull stream + result in the background, funnelling into the queue.
			const settle = (async () => {
				try {
					if (run.supports('stream')) {
						for await (const message of run.stream()) {
							for (const out of converter.convert(message)) queue.push(out);
						}
					}
					const result = await run.wait();
					for (const out of converter.finalize(result)) queue.push(out);
					queue.close();
				} catch (error) {
					// The partial answer first, then the error that ended the run.
					if (error instanceof CursorRunFailedError) for (const out of error.pending) queue.push(out);
					queue.fail(error);
				}
			})();

			try {
				for await (const out of queue.drain()) yield out;
				await settle;
			} finally {
				signal.removeEventListener('abort', onAbort);
			}
		};

		try {
			yield* restartingRuns({ inbox: runState.inbox, prompt, signal: controller.signal, run: runTurn });
		} catch (error) {
			handleStreamError(error);
		} finally {
			try { agent.close(); } catch { /* fire-and-forget */ }
			// Retire THIS run only — another chat session of the same project may
			// still be streaming on this instance.
			this.forgetRun(runState);
		}
	}

	/** Hand a message sent mid-turn to the run (see restartingRuns). */
	async steer(owner: AbortController, delivery: SteerDelivery): Promise<boolean> {
		const [runState] = this.runs.select(owner);
		return !!runState && runState.inbox.offer([delivery]);
	}

	/** Drop a finished run and the asks only it could answer. */
	private forgetRun(runState: CursorRunState): void {
		this.runs.remove(runState);
		for (const [id, pending] of this.pendingAsks) {
			if (pending.owner === runState) this.pendingAsks.delete(id);
		}
		runState.run = null;
		runState.agent = null;
	}

	/**
	 * Cancel the run whose AbortController is `owner`, and only that run.
	 */
	async cancel(owner: AbortController): Promise<void> {
		await this.stopRuns(this.runs.select(owner));
	}

	/**
	 * Tear down the given runs. `cancel` passes the one run it was asked to
	 * stop; `dispose` passes them all. Nothing else may reach this.
	 */
	private async stopRuns(targets: CursorRunState[]): Promise<void> {
		for (const runState of targets) {
			// Release the parked AskUserQuestion callbacks of THIS run so it can
			// settle. Another run's parked ask is left alone — it is still live and
			// still waiting for a real answer.
			for (const [id, pending] of this.pendingAsks) {
				if (pending.owner !== runState) continue;
				pending.resolve('User did not answer the question.');
				this.pendingAsks.delete(id);
			}

			// Abort the local controller first (cuts the for-await loop), then RPC.
			if (!runState.controller.signal.aborted) runState.controller.abort();

			const run = runState.run;
			this.forgetRun(runState);
			if (run) {
				try { await run.cancel(); } catch { /* may already be terminal */ }
			}
		}
	}

	async interrupt(owner: AbortController): Promise<void> {
		const targets = this.runs.select(owner);
		for (const runState of targets) {
			if (runState.run) {
				try { await runState.run.cancel(); } catch { /* ignore */ }
			}
		}
	}

	resolveUserAnswer(toolUseId: string, answers: Record<string, string>): boolean {
		const pending = this.pendingAsks.get(toolUseId);
		if (!pending) {
			debug.warn('engine', `Cursor resolveUserAnswer: no pending question for ${toolUseId}`);
			return false;
		}
		pending.resolve(formatAnswers(pending.questions, answers));
		this.pendingAsks.delete(toolUseId);
		return true;
	}

	/**
	 * One-shot structured JSON generation. Cursor local agents always expose the
	 * built-in coding tools, so we instruct the model to answer with JSON only and
	 * parse the final result text.
	 */
	async generateStructured<T = unknown>(options: StructuredGenerationOptions): Promise<T> {
		const { prompt, modelId, schema, projectPath, accountId } = options;

		const account = (accountId != null ? engineQueries.getAccount(accountId) : null) ?? getActiveCursorAccount();
		if (!account) throw new Error('Cursor is not configured.');
		const apiKey = resolveCursorApiKey(account);

		const { Agent } = await loadEngineSdk<typeof import('@cursor/sdk')>('cursor', '@cursor/sdk');
		const agent = await Agent.create({
			apiKey,
			model: { id: modelId },
			local: { cwd: resolveOsPath(projectPath), store: await getCursorStore(projectPath) },
		});
		try {
			const run = await agent.send(buildJsonPrompt(prompt, schema));
			const result = await run.wait();
			if (!result.result?.trim()) throw emptyGenerationError('Cursor');
			return extractJson<T>(result.result);
		} finally {
			try { agent.close(); } catch { /* ignore */ }
		}
	}
}
