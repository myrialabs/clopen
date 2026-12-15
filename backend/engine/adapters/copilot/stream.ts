/**
 * Copilot Engine Adapter
 *
 * Wraps the @microsoft/copilot-sdk into the AIEngine interface.
 * One CopilotClient per project — abort controllers and active sessions are
 * isolated by the per-project engine registry in backend/engine/index.ts.
 *
 * The runtime runs as a child process (`RuntimeConnection.forSpawnedStdio`),
 * not in process — SDK v2's default. In process, the native runtime shares
 * Clopen's process: a panic in it takes the whole server down, it cannot be
 * killed when it hangs, a Stack update needs a restart to load, and it takes
 * Clopen's own environment, which a per-client `env` cannot replace.
 */

import type {
	CopilotClient,
	CopilotSession,
	CreateSessionOptions,
	ResumeSessionOptions,
	SessionEvent,
	Model,
	MessageOptions,
	UserInputResponse,
} from '@microsoft/copilot-sdk';
import { loadEngineSdk } from '$backend/engine/sdk-loader';
import type { EngineOutput, EngineModel, BackgroundTaskOutput } from '$shared/types/unified';
import type { AIEngine, EngineQueryOptions, StructuredGenerationOptions, SteerDelivery } from '../../types';
import { buildJsonPrompt, extractJson, emptyGenerationError } from '../../structured-helpers';
import { engineQueries } from '$backend/database/queries/engine-queries';
import { resolveOsPath, getEngineUserConfigDir } from '$backend/utils/paths';
import { getCleanSpawnEnv } from '$backend/utils/env';
import { debug } from '$shared/utils/logger';
import { getCopilotMcpConfig } from '../../../mcp';
import { EngineRuns } from '../run-registry';
import { RunInbox } from '../steering';
import { artifactFilter } from '$backend/profiles';
import { syncSkills, copilotSkillDirectories } from '$backend/skills';
import { syncEngineArtifacts, buildArtifactsPromptContext } from '$backend/engine/artifact-sync';
import { resolveProjectBridge } from '$backend/artifacts/project';
import { resolvePermissionsFromDb } from '$backend/permissions';
import { handleStreamError, buildSessionError } from './error-handler';
import { fetchCopilotModels } from './models';
import { buildCopilotManagedSettings, enforceCopilotPermission } from './permissions';
import { copilotBackgroundWork, appendShellOutput, type ShellOutputBuffer } from './background';
import { BackgroundTaskTracker } from '../background-tasks';

type MessageAttachment = NonNullable<MessageOptions['attachments']>[number];
type CopilotReasoningEffort = NonNullable<NonNullable<ResumeSessionOptions['inference']>['reasoningEffort']>;

/**
 * Every level the SDK's `reasoningEffort` accepts. Typed against the SDK union
 * so a level it drops is a compile error here. The picker only offers what the
 * model reports in `supportedReasoningEfforts`; this guards against a stale
 * per-model default from another engine reaching the SDK.
 */
const COPILOT_EFFORTS: ReadonlySet<string> = new Set<CopilotReasoningEffort>(['low', 'medium', 'high', 'xhigh', 'max']);

import {
	createStreamConverterState,
	convertSessionStart,
	convertTurnStart,
	convertTurnEnd,
	convertReasoning,
	convertReasoningDelta,
	convertMessageDelta,
	convertAssistantMessage,
	convertToolStart,
	convertToolComplete,
	captureUsage,
	tallyUsage,
	buildResultEvent,
	flushPending,
	resolveParentToolUseId,
	convertSubagentStarted,
	convertSubagentEnded,
	recordCallFailure,
	convertTurnRetry,
	convertQuotaObservation,
	noteAutoModeResolved,
	noteCompactionStart,
	convertCompactionComplete,
} from './message-converter';

const ABORT_TIMEOUT_MS = 5000;

/**
 * Pending AskUserQuestion entry — the Copilot SDK's `onUserInputRequest`
 * callback is parked on a Promise stored here, keyed by the `toolCallId`
 * of the originating `ask_user` tool block. `resolveUserAnswer` looks it
 * up and resolves the Promise, unblocking the SDK so the agent's turn
 * can continue.
 *
 * `choices` is captured so we can decide `wasFreeform` (Copilot's SDK
 * field) by checking whether the user's answer is one of the predefined
 * choices — a freeform answer would mean the user typed something not
 * in the choices array.
 */
interface PendingCopilotUserAnswer {
	resolve: (response: UserInputResponse) => void;
	choices?: string[];
}

/**
 * One stream in flight on this instance.
 */
interface CopilotRun {
	/** Identity of the run — the controller the caller passed to streamQuery. */
	controller: AbortController;
	session: CopilotSession | null;
	/** Correlates `onUserInputRequest` with the toolCallId seen on the event stream. */
	pendingAskUserToolCallId: string | null;
	/** `user_input.requested` request id → its `ask_user` toolCallId. */
	askUserRequests: Map<string, string>;
	/** The run's background work (see background.ts). */
	background: BackgroundTaskTracker;
	/** Latest shell tool call per command — Copilot's shell tasks do not name theirs. */
	shellCalls: Map<string, string>;
	/** Live output per shell tool call, from `tool.shell_output`. */
	shellOutput: Map<string, ShellOutputBuffer>;
	/** Open while the run takes messages sent mid-turn (see steer). */
	inbox: RunInbox;
	steering: CopilotSteering;
}

/**
 * Messages sent mid-turn on their way into a Copilot session: `send` with
 * `mode: 'immediate'` returns the message id, and the session's `user.message`
 * carrying that id is it taking the message in. Either can come first.
 */
interface CopilotSteering {
	/** Sends not answered yet. */
	sending: number;
	/** Message id → delivery, sent and not yet taken in. */
	awaiting: Map<string, string>;
	/** `user.message` ids seen before their send answered. */
	seen: Set<string>;
	/** The session went idle and nothing has started since. */
	idle: boolean;
	/** Report to the run's event loop; set once the loop exists. */
	notify: (event: SteeringNotice) => void;
}

/** Synthetic entries the steering puts on a run's event queue. */
type SteeringNotice =
	| { type: 'clopen.prompt_accepted'; deliveryId: string }
	| { type: 'clopen.steer_failed' };

function isSteeringNotice(event: { type: string }): event is SteeringNotice {
	return event.type === 'clopen.prompt_accepted' || event.type === 'clopen.steer_failed';
}

export class CopilotEngine implements AIEngine {
	readonly name = 'copilot' as const;

	private _isInitialized = false;
	private client: CopilotClient | null = null;
	/**
	 * Every stream in flight, keyed by the AbortController its caller passed to
	 * streamQuery. One instance serves all chat sessions of a project, so the
	 * Copilot session of a stream belongs to the run — a field would hold only
	 * the most recent one and cancelling any chat would abort another chat's
	 * session.
	 */
	private runs = new EngineRuns<CopilotRun>();
	private modelsCache: Model[] | null = null;

	/**
	 * AskUserQuestion bookkeeping. The Copilot SDK splits the `ask_user`
	 * flow across two channels:
	 *   - the `assistant.message` / `tool.execution_start` /
	 *     `user_input.requested` events all carry the `toolCallId` of the
	 *     `ask_user` invocation (matching the tool_use block in the UI)
	 *   - `onUserInputRequest` callback carries the question/choices and,
	 *     since SDK v2, the `requestId` of its `user_input.requested` event —
	 *     but NOT the toolCallId
	 *
	 * To correlate the two the run maps each `user_input.requested`
	 * requestId to its toolCallId (`askUserRequests`) and also captures the
	 * most recent `ask_user` toolCallId into `pendingAskUserToolCallId`,
	 * for when the callback beats that event; the callback reads them. Only one `ask_user` can be outstanding per session
	 * at a time (the SDK blocks the agent's turn until the callback returns),
	 * so a single slot PER RUN is sufficient — but it cannot be a single slot
	 * per instance, which two concurrent chats of a project would share.
	 */
	private pendingUserAnswers = new Map<string, PendingCopilotUserAnswer & { owner: CopilotRun }>();

	get isInitialized(): boolean {
		return this._isInitialized;
	}

	get isActive(): boolean {
		return this.runs.isActive;
	}

	/**
	 * Start the runtime once per instance. The client-level token only
	 * authenticates the runtime process and the model listing; every session
	 * carries its own account's token (see `sessionAuth`), so a stream on another
	 * account no longer tears the client down — which used to abort every other
	 * chat streaming on this instance.
	 */
	async initialize(accountId?: number): Promise<void> {
		if (this._isInitialized) return;

		const account = resolveCopilotAccount(accountId);
		const { CopilotClient, RuntimeConnection } = await loadEngineSdk<typeof import('@microsoft/copilot-sdk')>('copilot', '@microsoft/copilot-sdk');

		this.client = new CopilotClient({
			// CLI-like coding tools and defaults; v2 has no implicit mode.
			mode: 'coding-agent',
			// A child process, never in process — see the header.
			runtime: RuntimeConnection.forSpawnedStdio({
				// Isolate Copilot state (session-state, session-store.db, logs) to
				// {clopenDir}/engine/copilot/user/ instead of the shared ~/.copilot. The
				// SDK forwards this as COPILOT_HOME to the spawned runtime.
				baseDirectory: getEngineUserConfigDir('copilot'),
				// Without this the runtime inherits the server's process.env, whose
				// NODE_ENV=production then reaches every command the agent runs.
				env: getCleanSpawnEnv(),
			}),
			github: { token: account.credential, useLoggedInUser: false },
			clientInfo: { applicationName: 'clopen' },
		});

		await this.client.start();
		this._isInitialized = true;
		debug.log('engine', `Copilot engine initialized (account ${account.id})`);
	}

	async dispose(): Promise<void> {
		await this.stopRuns(this.runs.all());

		if (this.client) {
			try {
				const errors = await this.client.stop();
				if (errors.length > 0) {
					debug.warn('engine', 'Copilot client.stop() reported errors:', errors);
				}
			} catch (error) {
				debug.warn('engine', 'Copilot client.stop() failed (non-fatal):', error);
				try {
					await this.client.forceStop();
				} catch (forceErr) {
					debug.warn('engine', 'Copilot client.forceStop() failed:', forceErr);
				}
			}
		}

		this.client = null;
		this.modelsCache = null;
		this._isInitialized = false;
		debug.log('engine', 'Copilot engine disposed');
	}

	async getAvailableModels(): Promise<EngineModel[]> {
		if (!this.client) {
			await this.initialize();
		}
		if (!this.client) {
			throw new Error('Copilot client unavailable.');
		}

		const result = await fetchCopilotModels(this.client, this.modelsCache);
		this.modelsCache = result.cache;
		return result.models;
	}

	async *streamQuery(options: EngineQueryOptions): AsyncGenerator<EngineOutput, void, unknown> {
		const { projectPath, prompt, resume, modelId, reasoningEffort, abortController, accountId } = options;

		// Unknown tokens are dropped so the SDK falls back to the model default.
		const effort = reasoningEffort && COPILOT_EFFORTS.has(reasoningEffort)
			? reasoningEffort as CopilotReasoningEffort
			: undefined;

		const auth = sessionAuth(accountId);
		if (!this._isInitialized || !this.client) {
			await this.initialize(accountId);
		}
		if (!this.client) {
			throw new Error('Copilot client unavailable.');
		}

		const controller = abortController || new AbortController();
		const run: CopilotRun = {
			controller,
			session: null,
			pendingAskUserToolCallId: null,
			askUserRequests: new Map(),
			background: new BackgroundTaskTracker(),
			shellCalls: new Map(),
			shellOutput: new Map(),
			inbox: new RunInbox(),
			steering: { sending: 0, awaiting: new Map(), seen: new Set(), idle: false, notify: () => {} }
		};
		this.runs.add(run);

		// Active Profile for this stream — scopes artifacts + connectors.
		const profileId = options.mcpContext?.profileId;
		const mcpProfileFilter = artifactFilter(profileId, 'mcp') ?? undefined;

		await syncSkills('copilot', profileId);
		await syncEngineArtifacts('copilot', profileId);
		// With COPILOT_HOME isolated, Copilot reads none of the user's skill
		// folders, so the skills this session may load are handed to it per
		// session, each read where it lives.
		const skillDirectories = copilotSkillDirectories(profileId);

		// Its Subagents still ride a synthetic global block that can't scope to
		// THIS session's Profile, so the profile-scoped preamble goes in the
		// prompt as the per-session signal.
		const resolvedProjectPath = resolveOsPath(projectPath);
		// Copilot reads `.github/*`, `.agents/skills`, `.claude/skills` and
		// AGENTS.md itself; the rest of the repo's artifacts join the preamble.
		const projectBridge = await resolveProjectBridge('copilot', resolvedProjectPath, options.mcpContext?.projectId);
		const artifactsContext = buildArtifactsPromptContext('copilot', profileId, projectBridge);

		// Resolve the permission policy once per stream; onPermissionRequest below
		// enforces it (Copilot otherwise approves every tool via approveAll).
		const permissions = resolvePermissionsFromDb('copilot', options.mcpContext?.projectId, profileId);
		const state = createStreamConverterState('', modelId);

		// Buffered queue between async event handler and the for-await consumer.
		const queue: SessionEvent[] = [];
		let waiter: ((value: SessionEvent | null) => void) | null = null;
		let finished = false;

		const pushEvent = (event: SessionEvent | null) => {
			if (waiter) {
				const w = waiter;
				waiter = null;
				w(event);
			} else if (event) {
				queue.push(event);
			}
		};
		run.steering.notify = (notice) => pushEvent(notice as unknown as SessionEvent);

		const handler = (event: SessionEvent) => {
			// Live shell output feeds the background task popover; it is kept
			// here, not passed down the queue — nothing in the turn renders it.
			if (event.type === 'tool.shell_output') {
				appendShellOutput(run.shellOutput, event.data.toolCallId, event.data.text);
				return;
			}
			// The session taking in a message sent mid-turn.
			if (event.type === 'user.message' && event.data.messageId) {
				const { messageId } = event.data;
				const deliveryId = run.steering.awaiting.get(messageId);
				if (deliveryId) {
					run.steering.awaiting.delete(messageId);
					run.steering.notify({ type: 'clopen.prompt_accepted', deliveryId });
				} else {
					run.steering.seen.add(messageId);
				}
			}
			// The Copilot SDK does NOT pass `toolCallId` to the
			// `onUserInputRequest` callback, so we have to capture it from
			// the surrounding event stream and read it inside the callback
			// (by requestId when `user_input.requested` arrived first).
			//
			// Capture order matters — `assistant.message` is dispatched
			// FIRST (when the model decides to call `ask_user`), then
			// `tool.execution_start`, then the RPC that triggers our
			// callback. `user_input.requested` is ephemeral and not
			// guaranteed to be observed before the callback fires (in
			// practice it can race or be dropped), so we cannot depend on
			// it alone — that was the bug behind the empty-answer
			// auto-resolve.
			if (event.type === 'assistant.message' && event.data.toolRequests) {
				for (const req of event.data.toolRequests) {
					if (req.name === 'ask_user') {
						run.pendingAskUserToolCallId = req.toolCallId;
					}
				}
			} else if (event.type === 'tool.execution_start' && event.data.toolName === 'ask_user') {
				run.pendingAskUserToolCallId = event.data.toolCallId;
			} else if (event.type === 'user_input.requested' && event.data.toolCallId) {
				run.pendingAskUserToolCallId = event.data.toolCallId;
				run.askUserRequests.set(event.data.requestId, event.data.toolCallId);
			}
			pushEvent(event);
		};

		const onAbort = () => {
			finished = true;
			pushEvent(null);
		};
		controller.signal.addEventListener('abort', onAbort, { once: true });

		const { approveAll } = await loadEngineSdk<typeof import('@microsoft/copilot-sdk')>('copilot', '@microsoft/copilot-sdk');

		try {
			const mcpConfig = getCopilotMcpConfig(mcpProfileFilter, options.mcpContext);

			const managedSettings = buildCopilotManagedSettings(permissions);

			const baseConfig: ResumeSessionOptions = {
				github: auth,
				// Re-supplied on every resume: the runtime does not persist injected
				// settings, and omitting them clears the layer.
				...(managedSettings && { policy: { managedSettings } }),
				...(skillDirectories.length > 0 && { skills: { directories: skillDirectories } }),
				permissions: {
					onRequest: (request, invocation) =>
						enforceCopilotPermission(permissions, request) ?? approveAll(request, invocation),
				},
				interaction: {
					// Enables the agent's `ask_user` tool. Without this callback the
					// SDK reports `requestUserInput: false` to the server and the
					// tool is not exposed to the model, so the AskUserQuestion
					// converter at message-converter.ts::normalizeAskUserQuestionInput
					// never fires. Mirrors the in-process callback pattern documented
					// in README.md §6.4 (Claude's `canUseTool`). The tool keeps its
					// default `legacy` shape (one question, optional choices): the
					// `elicitation` variant turns it into a JSON-schema form whose
					// tool input the AskUserQuestion converter does not read.
					onUserInputRequest: async (request) => {
						// Match Claude's `canUseTool` and OpenCode's `question.asked`
						// patterns: park the callback on a Promise and only resolve
						// it when the user submits an answer via the chat UI (routed
						// through `resolveUserAnswer` below). Returning early would
						// inject a fake answer into the model's context.
						//
						// The request names its `user_input.requested` event by
						// `requestId`, which carries the toolCallId — exact when that
						// event came first. Otherwise `pendingAskUserToolCallId`, the
						// latest `ask_user` call captured from `assistant.message` /
						// `tool.execution_start` (see handler above). If both are
						// missing, fall back to a synthetic id so `cancel()` can still
						// release the Promise — but log loudly because the chat UI's
						// answer submission won't reach this entry.
						const requested = request.requestId ? run.askUserRequests.get(request.requestId) : undefined;
						if (request.requestId) run.askUserRequests.delete(request.requestId);
						const captured = requested ?? run.pendingAskUserToolCallId;
						run.pendingAskUserToolCallId = null;
						const toolCallId = captured ?? `copilot-ask-user-${crypto.randomUUID()}`;

						if (captured) {
							debug.log('engine', `Copilot ask_user: parking on resolveUserAnswer (toolCallId: ${toolCallId})`);
						} else {
							debug.warn('engine', `Copilot ask_user: no toolCallId captured from event stream — parked on synthetic id ${toolCallId} (UI answer will not unblock; only cancel() will)`);
						}

						return await new Promise<UserInputResponse>((resolve) => {
							this.pendingUserAnswers.set(toolCallId, {
								resolve,
								choices: request.choices,
								owner: run,
							});
						});
					},
				},
				model: modelId,
				...(effort && { inference: { reasoningEffort: effort } }),
				workingDirectory: resolvedProjectPath,
				events: {
					onEvent: handler,
					// Emit assistant.message_delta / assistant.reasoning_delta events
					// so the chat UI can render text token-by-token.
					streaming: true,
					// Sub-agent (`task`) activity is rendered nested inside the parent
					// Agent tool block (see frontend/utils/chat/tool-handler.ts), not as
					// live deltas in the main stream. Suppressing sub-agent streaming
					// keeps reasoning/text from sub-agents from leaking into the main
					// turn; the final non-streaming `assistant.message`,
					// `assistant.reasoning`, and `tool.execution_*` events still arrive
					// and are routed via parent.toolUseId.
					includeSubAgentStreamingEvents: false,
				},
				// Custom MCP tools served from Clopen's in-process remote MCP HTTP
				// endpoint (`/mcp`). Same `clopen-mcp` namespace and URL Open Code
				// and Codex consume — see backend/engine/README.md §10.12.
				...(Object.keys(mcpConfig).length > 0 && { mcp: { servers: mcpConfig } }),
			};

			let session: CopilotSession;
			if (resume) {
				// Fork on EVERY resume — same semantics as Claude
				// (`forkSession: true`) and OpenCode (`client.session.fork()`):
				// each turn must produce a brand-new session id so the original
				// branch's history is never mutated and the multi-branch
				// checkpoint tree stays consistent.
				//
				// Uses `client.rpc.sessions.fork` (added in @github/copilot-sdk
				// 1.0.0-beta.4, still @experimental in @microsoft/copilot-sdk 2 —
				// see dist/generated/rpc.d.ts::SessionsForkRequest).
				// Falls back to plain resume if the SDK rejects the fork (source
				// session no longer on disk, server doesn't support the RPC, etc.).
				let resumeId = resume;
				try {
					const result = await this.client.rpc.sessions.fork({ sessionId: resume });
					resumeId = result.sessionId;
				} catch (forkErr) {
					debug.warn('engine', `Copilot fork failed for ${resume}, falling back to plain resume (non-fatal):`, forkErr);
				}

				try {
					session = await this.client.resumeSession(resumeId, baseConfig);
					debug.log('engine', `Copilot resumed session: ${resumeId}${resumeId === resume ? '' : ` (forked from ${resume})`}`);
					await reloadInstructions(session);
				} catch (error) {
					debug.warn('engine', `Failed to resume Copilot session ${resumeId}, creating fresh:`, error);
					session = await this.client.createSession(freshSessionConfig(baseConfig));
				}
			} else {
				session = await this.client.createSession(freshSessionConfig(baseConfig));
			}

			run.session = session;
			state.sessionId = session.sessionId;

			// Send the prompt — fire-and-forget; events arrive via the queue.
			const promptText = artifactsContext
				? `${artifactsContext}\n\n${extractPromptText(prompt)}`
				: extractPromptText(prompt);
			const promptAttachments = extractPromptAttachments(prompt);
			const sendPromise = session.send({
				prompt: promptText,
				...(promptAttachments.length > 0 && { attachments: promptAttachments }),
			}).catch(error => {
				debug.error('engine', 'Copilot session.send error:', error);
				pushEvent({
					type: 'session.error',
					id: crypto.randomUUID(),
					parentId: null,
					timestamp: new Date().toISOString(),
					data: {
						errorType: 'query',
						message: error instanceof Error ? error.message : String(error),
					},
				} as SessionEvent);
			});

			// Drain the event queue.
			while (!finished) {
				if (controller.signal.aborted) break;

				const event: SessionEvent | null = queue.length > 0
					? queue.shift()!
					: await new Promise<SessionEvent | null>(resolve => {
						waiter = resolve;
					});

				if (!event || controller.signal.aborted) break;

				const notice = event as unknown as { type: string };
				if (isSteeringNotice(notice)) {
					if (notice.type === 'clopen.prompt_accepted') {
						yield { type: 'prompt_accepted', deliveryId: notice.deliveryId };
					} else if (run.steering.idle && run.steering.sending === 0 && run.steering.awaiting.size === 0) {
						// The send that kept an idle session open failed: nothing will come.
						run.inbox.close();
						finished = true;
					}
					continue;
				}
				if (event.type === 'assistant.turn_start') run.steering.idle = false;

				// Resolve the parent Agent (`task`) tool call id for events
				// originating inside a sub-agent. Null for the root agent and
				// session-level events. Stamped on persisted messages so the
				// frontend grouper nests sub-agent activity under the parent
				// Agent tool — same shape Claude/OpenCode produce.
				const parentToolUseId = resolveParentToolUseId(event, state);

				// Retry reporting (root agent only — a sub-agent's retry stalls
				// inside its Agent block, which the protocol cannot carry).
				// `model.turn_retry` is outside the typed union, so it is matched
				// on the raw type before the typed switch.
				if (!parentToolUseId) {
					const rawType = (event as { type: string }).type;
					if (rawType === 'model.turn_retry') {
						yield convertTurnRetry(state);
						continue;
					}
					if (event.type === 'model.call_failure') {
						recordCallFailure(event.data, state);
						continue;
					}
					if (event.type === 'assistant.message_delta' || event.type === 'assistant.reasoning_delta' || event.type === 'assistant.message') {
						state.retryAttempt = 0;
					}
				}

				switch (event.type) {
					case 'session.start':
						yield convertSessionStart(event.data, state.modelId);
						break;

					case 'assistant.turn_start':
						// Sub-agent turn lifecycle is internal to the Agent tool block —
						// don't toggle the main chat's stream lifecycle for it.
						if (parentToolUseId) break;
						yield convertTurnStart(state);
						break;

					case 'assistant.reasoning_delta':
						if (parentToolUseId) break;
						yield* convertReasoningDelta(event.data, state);
						break;

					case 'assistant.reasoning':
						yield* convertReasoning(event.data, state, parentToolUseId);
						break;

					case 'assistant.message_delta':
						if (parentToolUseId) break;
						yield* convertMessageDelta(event.data, state);
						break;

					case 'assistant.message':
						// May yield previously-buffered messages; the new message
						// is buffered until assistant.usage attaches token counts.
						yield* convertAssistantMessage(event.data, state, parentToolUseId);
						break;

					case 'tool.execution_start':
						// Normally we DON'T flush pending assistant messages
						// here — the SDK typically emits `assistant.usage`
						// AFTER `assistant.message` but BEFORE this event, and
						// we want to preserve that usage attachment by leaving
						// messages buffered. Tool start has no user-visible
						// output so deferring is usually safe.
						//
						// EXCEPTION: `ask_user` parks the SDK on the
						// `onUserInputRequest` callback (see baseConfig above),
						// so no further events arrive until the user responds.
						// If we don't flush here, the assistant.message holding
						// the `ask_user` tool_use block stays buffered forever
						// and the AskUserQuestion bubble never reaches the UI
						// — leaving the user with no way to answer.
						if (event.data.toolName === 'ask_user') {
							yield* flushPending(state);
						}
						rememberShellCall(run, event.data);
						yield* convertToolStart(event.data, state);
						break;

					case 'tool.execution_complete':
						yield* flushPending(state);
						yield* convertToolComplete(event.data, state, parentToolUseId);
						break;

					case 'assistant.usage':
						// Sub-agent usage belongs to its own LLM call, not the main
						// turn — don't attach it to a parent message, but the turn
						// still spent it.
						if (parentToolUseId) {
							tallyUsage(event.data, state);
							break;
						}
						// Attaches usage to the last pending message and flushes.
						yield* captureUsage(event.data, state);
						break;

					case 'assistant.turn_end':
						if (parentToolUseId) break;
						for (const ev of convertTurnEnd(event.data, state)) {
							yield ev;
						}
						break;

					case 'subagent.started':
						yield* convertSubagentStarted(event, state);
						break;

					case 'subagent.completed':
					case 'subagent.failed':
						yield* convertSubagentEnded(event, state);
						break;

					case 'abort':
						finished = true;
						break;

					case 'session_limits_exhausted.requested': {
						// Added in @github/copilot-sdk 1.0.9. The model request is
						// BLOCKED until a client answers this over `rpc.ui` — an
						// unhandled one hangs the turn with no output at all.
						//
						// The available actions are `add` / `set` / `unset` / `cancel`,
						// i.e. three of them raise (or remove) the user's AI-credit
						// ceiling. Clopen never spends on someone's behalf, so it
						// cancels the blocked request and reports the numbers; raising
						// the limit stays a deliberate act in GitHub's own settings.
						const { requestId, usedAiCredits, maxAiCredits } = event.data;
						void session.rpc.ui
							.handlePendingSessionLimitsExhausted({ requestId, response: { action: 'cancel' } })
							.catch((error: unknown) => debug.warn('engine', 'Copilot session-limit cancel failed:', error));
						yield {
							type: 'notification',
							sessionId: state.sessionId,
							level: 'error',
							title: 'Copilot AI credit limit reached',
							message: `This session used ${usedAiCredits} of ${maxAiCredits} AI credits, so the request was cancelled. Raise the limit in your GitHub Copilot settings to continue.`,
						};
						break;
					}

					case 'session.error':
						throw buildSessionError(event.data);

					// Which model Auto picked; stamped on the turn's messages.
					case 'session.auto_mode_resolved':
						if (!parentToolUseId) noteAutoModeResolved(event.data, state);
						break;

					case 'session.quota_observation': {
						const rateLimit = convertQuotaObservation(event.data, state);
						if (rateLimit) yield rateLimit;
						break;
					}

					// A sub-agent compacting its own context does not change the
					// chat's, so only the main conversation writes a boundary.
					case 'session.compaction_start':
						if (!parentToolUseId) noteCompactionStart(event.data, state);
						break;

					case 'session.compaction_complete':
						if (parentToolUseId) break;
						yield* flushPending(state);
						yield* convertCompactionComplete(event.data, state);
						break;

					case 'session.background_tasks_changed': {
						// No payload — read the list. A failed read keeps the last one.
						try {
							const { tasks } = await session.rpc.tasks.list();
							yield copilotBackgroundWork(run.background, state.sessionId, tasks, run.shellCalls);
						} catch (error) {
							debug.warn('engine', 'Copilot tasks.list failed (non-fatal):', error);
						}
						break;
					}

					case 'session.idle':
						yield* flushPending(state);
						yield buildResultEvent(state, !!event.data?.aborted);
						// A message sent mid-turn and not taken in yet starts the next
						// turn of this session: stay for it.
						run.steering.idle = true;
						if (run.steering.sending === 0 && run.steering.awaiting.size === 0) {
							run.inbox.close();
							finished = true;
						}
						break;
				}
			}

			await sendPromise;
		} catch (error) {
			handleStreamError(error);
		} finally {
			controller.signal.removeEventListener('abort', onAbort);
			run.inbox.close();

			if (run.session) {
				try {
					await run.session.disconnect();
				} catch (error) {
					debug.warn('engine', 'Copilot session.disconnect failed (non-fatal):', error);
				}
			}
			// Retire THIS run only — another chat session of the same project may
			// still be streaming on this instance.
			this.forgetRun(run);
		}
	}

	/**
	 * Send what the user sent mid-turn into the run's session (see
	 * AIEngine.steer). `immediate` hands it to the agent loop now; the loop
	 * reads it at its next model request, or starts a turn with it when idle.
	 */
	async steer(owner: AbortController, delivery: SteerDelivery): Promise<boolean> {
		const [run] = this.runs.select(owner);
		const session = run?.session;
		if (!run || !session || !run.inbox.offer([delivery])) return false;
		run.inbox.take();
		const steering = run.steering;
		steering.sending++;
		try {
			const attachments = extractPromptAttachments(delivery.prompt);
			const messageId = await session.send({
				prompt: extractPromptText(delivery.prompt),
				...(attachments.length > 0 && { attachments }),
				mode: 'immediate',
			});
			if (steering.seen.delete(messageId)) steering.notify({ type: 'clopen.prompt_accepted', deliveryId: delivery.id });
			else steering.awaiting.set(messageId, delivery.id);
			return true;
		} catch (error) {
			debug.warn('engine', 'Copilot could not take a message mid-turn:', error);
			steering.notify({ type: 'clopen.steer_failed' });
			return false;
		} finally {
			steering.sending--;
		}
	}

	/**
	 * The output of one background shell of a run: what `tool.shell_output`
	 * streamed for its tool call, else — a shell started before this run, or
	 * one not yet linked to its call — the recent lines `tasks.getProgress` keeps.
	 */
	async readBackgroundOutput(owner: AbortController, taskId: string): Promise<BackgroundTaskOutput | null> {
		for (const run of this.runs.select(owner)) {
			if (!run.session) continue;
			const toolCallId = run.background.toolUseIdOf(taskId);
			const streamed = toolCallId ? run.shellOutput.get(toolCallId) : undefined;
			if (streamed) return { output: streamed.text, truncated: streamed.truncated };
			try {
				const progress = await run.session.rpc.tasks.getProgress({ id: taskId });
				const shell = progress?.progress;
				if (shell?.type !== 'shell') return null;
				// Copilot keeps only recent lines.
				return { output: shell.recentOutput ?? '', truncated: true };
			} catch (error) {
				debug.warn('engine', `Copilot tasks.getProgress(${taskId}) failed:`, error);
				return null;
			}
		}
		return null;
	}

	/** Stop one background task of a run; the run and its other tasks keep going. */
	async stopBackgroundTask(owner: AbortController, taskId: string): Promise<boolean> {
		for (const run of this.runs.select(owner)) {
			if (!run.session) continue;
			try {
				const { cancelled } = await run.session.rpc.tasks.cancel({ id: taskId });
				return cancelled;
			} catch (error) {
				debug.warn('engine', `Copilot tasks.cancel(${taskId}) failed:`, error);
				return false;
			}
		}
		return false;
	}

	/** Drop a finished run and the questions only it could answer. */
	private forgetRun(run: CopilotRun): void {
		this.runs.remove(run);
		for (const [toolCallId, pending] of this.pendingUserAnswers) {
			if (pending.owner === run) this.pendingUserAnswers.delete(toolCallId);
		}
		run.session = null;
		run.pendingAskUserToolCallId = null;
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
	private async stopRuns(targets: CopilotRun[]): Promise<void> {
		for (const run of targets) {
			// 1. Release THIS run's parked `onUserInputRequest` callbacks with an
			// empty answer so the SDK isn't left blocked on a Promise that will
			// never resolve. Empty `answer` + `wasFreeform: false` is the SDK-safe
			// way to unblock without injecting fake user input. Another run's
			// parked callback stays — its session is still live.
			for (const [toolCallId, pending] of this.pendingUserAnswers) {
				if (pending.owner !== run) continue;
				pending.resolve({ answer: '', wasFreeform: false });
				this.pendingUserAnswers.delete(toolCallId);
			}

			// 2. Abort the local stream first so the loop exits even if RPC hangs.
			const session = run.session;
			if (!run.controller.signal.aborted) run.controller.abort();
			this.forgetRun(run);

			// 3. Tell the Copilot server to stop processing (with timeout).
			if (session) {
				try {
					await Promise.race([
						session.abort(),
						new Promise<void>(resolve => setTimeout(resolve, ABORT_TIMEOUT_MS)),
					]);
					debug.log('engine', 'Copilot session aborted:', session.sessionId);
				} catch (error) {
					debug.warn('engine', 'Copilot session.abort failed (non-fatal):', error);
				}
			}
		}
	}

	async interrupt(owner: AbortController): Promise<void> {
		await this.stopRuns(this.runs.select(owner));
	}

	/**
	 * Resolve a pending Copilot AskUserQuestion. Routed here from
	 * `backend/chat/stream-manager.ts::resolveUserAnswer` when the user
	 * submits an answer via the `chat:ask-user-answer` WS event.
	 *
	 * The unified UI passes `answers` keyed by question text. Copilot's
	 * `ask_user` only ever has a single question per call, so we take the
	 * first value and feed it to the SDK as `{ answer, wasFreeform }`.
	 * `wasFreeform` is derived by checking whether the answer matches one
	 * of the predefined `choices` captured when the callback was parked.
	 */
	/**
	 * One-shot structured JSON generation via prompt engineering.
	 *
	 * The Copilot SDK has no native `outputSchema` / `response_format`
	 * option, so we instruct the model to emit JSON only, disable every
	 * tool with `availableTools: []`, and parse the assistant's final
	 * message text.
	 */
	async generateStructured<T = unknown>(options: StructuredGenerationOptions): Promise<T> {
		const {
			prompt,
			modelId,
			schema,
			projectPath,
			abortController,
			accountId,
		} = options;

		const auth = sessionAuth(accountId);
		if (!this._isInitialized || !this.client) {
			await this.initialize(accountId);
		}
		if (!this.client) {
			throw new Error('Copilot client unavailable.');
		}

		const { approveAll } = await loadEngineSdk<typeof import('@microsoft/copilot-sdk')>('copilot', '@microsoft/copilot-sdk');

		const controller = abortController || new AbortController();
		const resolvedProjectPath = resolveOsPath(projectPath);
		const jsonPrompt = buildJsonPrompt(prompt, schema);

		const session = await this.client.createSession({
			github: auth,
			model: modelId,
			workingDirectory: resolvedProjectPath,
			permissions: { onRequest: approveAll },
			tools: { availableTools: [] },
			events: { streaming: false },
		});

		const onAbort = () => {
			session.abort().catch((err) => {
				debug.warn('engine', 'Copilot structured: abort failed (non-fatal):', err);
			});
		};
		controller.signal.addEventListener('abort', onAbort, { once: true });

		debug.log('engine', `[copilot structured] sending prompt to session ${session.sessionId}, model=${modelId}`);

		try {
			const final = await session.sendAndWait({ prompt: jsonPrompt });
			if (!final?.data?.content) {
				throw emptyGenerationError('GitHub Copilot', 'no assistant message content');
			}
			return extractJson<T>(final.data.content);
		} finally {
			controller.signal.removeEventListener('abort', onAbort);
			try {
				await session.disconnect();
			} catch (error) {
				debug.warn('engine', 'Copilot structured: session.disconnect failed (non-fatal):', error);
			}
		}
	}

	resolveUserAnswer(toolUseId: string, answers: Record<string, string>): boolean {
		const pending = this.pendingUserAnswers.get(toolUseId);
		if (!pending) {
			debug.warn('engine', 'Copilot resolveUserAnswer: no pending question for toolUseId:', toolUseId);
			return false;
		}

		const answer = Object.values(answers)[0] ?? '';
		const wasFreeform = pending.choices ? !pending.choices.includes(answer) : true;

		debug.log('engine', `Copilot resolveUserAnswer (toolUseId: ${toolUseId}, wasFreeform: ${wasFreeform})`);
		pending.resolve({ answer, wasFreeform });
		this.pendingUserAnswers.delete(toolUseId);
		return true;
	}
}

// ============================================================================
// Helpers
// ============================================================================

/** Remember a shell call's command, to name it on the background task it may become. */
function rememberShellCall(run: CopilotRun, data: { toolCallId: string; toolName: string; arguments?: unknown }): void {
	if (data.toolName !== 'bash' && data.toolName !== 'shell' && data.toolName !== 'powershell') return;
	const command = (data.arguments as { command?: unknown } | undefined)?.command;
	if (typeof command === 'string' && command) run.shellCalls.set(command, data.toolCallId);
}

function resolveCopilotAccount(accountId?: number) {
	const account = accountId != null
		? engineQueries.getAccount(accountId)
		: engineQueries.getActiveAccountForEngine('copilot');
	if (!account) {
		throw new Error('Copilot is not configured. Add a Personal Access Token in Settings → Engines → Copilot.');
	}
	return account;
}

/**
 * Per-session GitHub identity. The runtime resolves this token into the
 * session's login, plan, endpoints and quota, independently of the client's
 * own token — so concurrent chats on different accounts share one runtime.
 */
function sessionAuth(accountId?: number): NonNullable<CreateSessionOptions['github']> {
	return { token: resolveCopilotAccount(accountId).credential };
}

/**
 * Create-time config. Instruction discovery is cached process-wide by the
 * runtime, and the client lives across turns while AGENTS.md, Copilot
 * instruction files and Clopen's artifact sync rewrite them — so every new
 * session re-reads them from disk instead of inheriting a stale cache.
 */
function freshSessionConfig(base: ResumeSessionOptions): CreateSessionOptions {
	return { ...base, instructions: { refreshCustomInstructions: true } };
}

/**
 * Resume-time counterpart of `refreshCustomInstructions`, which only exists on
 * create. Experimental RPC, so a failure is logged and the turn carries on with
 * the instructions the runtime already has.
 */
async function reloadInstructions(session: CopilotSession): Promise<void> {
	try {
		await session.rpc.instructions.reload();
	} catch (error) {
		debug.warn('engine', 'Copilot instructions.reload failed (non-fatal):', error);
	}
}

function extractPromptText(prompt: EngineQueryOptions['prompt']): string {
	const parts: string[] = [];
	for (const block of prompt.content) {
		if (block.type === 'text') {
			parts.push(block.text);
		}
	}
	return parts.join('\n').trim();
}

/**
 * Image / document blocks → Copilot `blob` attachments.
 *
 * The SDK takes raw base64 in `data` plus a `mimeType` (see its README, "Image
 * Support"), which lines up 1:1 with our unified blocks — no temp files needed,
 * unlike the Codex path. Before this existed the adapter forwarded text only,
 * so every attachment the user added was silently dropped even though
 * `models.ts` advertises `image: !!supports?.vision`.
 */
function extractPromptAttachments(prompt: EngineQueryOptions['prompt']): MessageAttachment[] {
	const attachments: MessageAttachment[] = [];
	for (const block of prompt.content) {
		if (block.type === 'image') {
			attachments.push({ type: 'blob', data: block.data, mimeType: block.mediaType });
		} else if (block.type === 'document') {
			attachments.push({
				type: 'blob',
				data: block.data,
				mimeType: block.mediaType,
				...(block.title ? { displayName: block.title } : {}),
			});
		}
	}
	return attachments;
}
