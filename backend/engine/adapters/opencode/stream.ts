/**
 * Open Code Engine Adapter
 *
 * Wraps the @opencode-ai/sdk into the AIEngine interface.
 * Converts Open Code messages/events → EngineOutput (unified types)
 * so stream-manager and frontend remain engine-agnostic.
 *
 * Server lifecycle is managed by ./server.ts (Bun.spawn).
 * This file only contains the OpenCodeEngine class (per-project instance).
 */

import type { EngineOutput, UserMessage } from '$shared/types/unified';
import type { AIEngine, EngineQueryOptions, StructuredGenerationOptions, SteerDelivery } from '../../types';
import type { EngineModel } from '$shared/types/unified';
import type {
	EventMessageUpdated,
	EventMessagePartUpdated,
	EventSessionIdle,
	EventSessionStatus,
	EventSessionError,
	Part,
	ToolPart,
	ReasoningPart,
	Message as OCMessage,
	OpencodeClient,
} from '@opencode-ai/sdk';
import { fetchOpenCodeModels } from './models';
import {
	convertAssistantMessages,
	convertPendingTextParts,
	convertResultMessage,
	convertSystemInitMessage,
	convertStreamStart,
	convertPartialTextDelta,
	convertStreamStop,
	convertToolUseOnly,
	convertToolResultOnly,
	convertReasoningMessage,
	convertPartialReasoningDelta,
	convertReasoningStreamStart,
	convertReasoningStreamStop,
	convertSubtaskToolUseOnly,
	getToolInput,
	mapToolName,
	TOOL_NAME_MAP,
} from './message-converter';
import { ensureClient, acquireServer, releaseServer, getDefaultServer, type ServerInstance } from './server';
import { syncSkills } from '$backend/skills';
import { syncEngineArtifacts, buildArtifactsPromptContext } from '$backend/engine/artifact-sync';
import { resolveProjectBridge } from '$backend/artifacts/project';
import { resolveOsPath } from '$backend/utils/paths';
import { artifactFilter } from '$backend/profiles';
import { buildOpenCodeInlineAgents } from '$backend/subagents';
import { getOpenCodeProfileDisabledToolIds } from '$backend/mcp';
import { resolvePermissionsFromDb, matchesAny, type ResolvedPermissions } from '$backend/permissions';
import { formatSessionError, handleStreamError } from './error-handler';
import { engineRetryStatus, retryGiveUpMessage } from '$shared/utils/engine-status';
import { mergeAdjacentTextParts } from '../prompt-parts';
import { buildJsonPrompt, extractJson, emptyGenerationError } from '../../structured-helpers';
import { EngineRuns } from '../run-registry';
import { RunInbox, acceptedEvents, joinDeliveries } from '../steering';
import { debug } from '$shared/utils/logger';

/**
 * Whether a permission policy blocks an OpenCode tool. Matched under BOTH the
 * raw OpenCode tool id (e.g. `bash`) and its canonical `mapToolName` form (e.g.
 * `Bash`, `mcp__server__tool`), so a rule written in either naming takes effect.
 * Deny wins; a non-empty allowlist blocks anything not matched under either name.
 */
function isOpenCodeToolBlocked(permissions: ResolvedPermissions, rawTool: string): boolean {
	const names = Array.from(new Set([rawTool, mapToolName(rawTool)].filter(Boolean)));
	if (names.some(n => matchesAny(permissions.deny, n))) return true;
	if (permissions.allow.length > 0 && !names.some(n => matchesAny(permissions.allow, n))) return true;
	return false;
}

/**
 * Per-prompt tool disable map (`{ toolId: false }`) enforcing the resolved
 * permission policy UP FRONT — OpenCode's `permission.asked` event only fires for
 * a subset of built-in tools (edit/bash/webfetch/…), never for read-only or MCP
 * tools, so a deny on those would otherwise be silently ignored (this is exactly
 * why a profile's MCP-tool deny worked on Claude's `canUseTool` but not here).
 * Passing the blocked tools as disabled removes them from the model's toolset
 * entirely — the OpenCode analogue of Claude/Qwen `excludeTools`.
 *
 * Coverage: every known built-in tool id plus each EXACT `mcp__<ns>__<tool>` deny
 * (mapped to OpenCode's `<ns>_<tool>` id). Wildcard MCP denies and allowlist-vs-
 * MCP remain best-effort (the full live MCP tool list isn't known synchronously
 * here) and still fall back to the bridge / permission.asked path.
 */
function buildOpenCodeToolDisableMap(permissions: ResolvedPermissions): Record<string, boolean> {
	const disable: Record<string, boolean> = {};
	// Built-in tools: test every OpenCode tool id we know the canonical name for.
	for (const rawTool of Object.keys(TOOL_NAME_MAP)) {
		if (isOpenCodeToolBlocked(permissions, rawTool)) disable[rawTool] = false;
	}
	// Exact MCP-tool denies → OpenCode's underscore-joined id (`<ns>_<tool>`).
	for (const pattern of permissions.deny) {
		if (pattern.endsWith('*')) continue;
		const m = /^mcp__(.+?)__(.+)$/.exec(pattern);
		if (m) disable[`${m[1]}_${m[2]}`] = false;
	}
	return disable;
}

/**
 * Ask the Open Code server to stop a session, bounded: the call can hang when
 * the server is busy, and every caller is already on its way out.
 */
async function abortServerSession(client: OpencodeClient, sessionId: string, directory?: string): Promise<void> {
	try {
		await Promise.race([
			client.session.abort({
				path: { id: sessionId },
				...(directory && { query: { directory } }),
			}),
			new Promise<void>(resolve => setTimeout(resolve, 5000))
		]);
		debug.log('engine', 'Open Code session aborted:', sessionId);
	} catch (error) {
		debug.warn('engine', 'Failed to abort Open Code session (non-fatal):', error);
	}
}

/**
 * Open Code retries a failed model request by itself and honours any
 * `retry-after`, however long — an exhausted free tier answers with an hour.
 * Its only sign is `session.status: { type: 'retry', attempt, message, next }`.
 * Returns the error to end the turn with when that retry is not worth waiting
 * for (see `retryGiveUpMessage`), else null.
 */
function openCodeRetryGiveUp(status: { message: string; next: number }): string | null {
	return retryGiveUpMessage({ delayMs: status.next - Date.now(), error: status.message });
}

/**
 * Watch one session's retries while a synchronous `session.prompt` waits —
 * that call shows no sign of life of its own. Calls `onGiveUp` once when a
 * retry is not worth waiting for. Best-effort: a watcher that cannot connect
 * leaves the caller's own deadline in charge. Stops when `signal` aborts.
 */
async function watchSessionRetries(
	client: OpencodeClient,
	sessionId: string,
	directory: string,
	signal: AbortSignal,
	onGiveUp: (reason: string) => void
): Promise<void> {
	let events: Awaited<ReturnType<OpencodeClient['event']['subscribe']>>;
	try {
		events = await client.event.subscribe({ query: { directory }, signal, sseMaxRetryAttempts: 1 });
	} catch {
		return;
	}
	void (async () => {
		try {
			for await (const event of events.stream) {
				if (signal.aborted) return;
				if ((event as { type: string }).type !== 'session.status') continue;
				const { sessionID, status } = (event as EventSessionStatus).properties;
				if (sessionID !== sessionId || status.type !== 'retry') continue;
				const reason = openCodeRetryGiveUp(status);
				if (reason) {
					onGiveUp(reason);
					return;
				}
			}
		} catch { /* closed by `signal` */ }
	})();
}

// ============================================================================
// OpenCode Engine (per-project instance)
// ============================================================================

/**
 * One stream in flight on this instance. Everything here used to be an instance
 * field, which only worked while a project never had two chats streaming at once.
 */
interface OpenCodeRun {
	/** Identity of the run — the controller the caller passed to streamQuery. */
	controller: AbortController;
	projectPath: string;
	/** The pooled per-Profile server this run is bound to. */
	server: ServerInstance | null;
	/** The pool hold taken for this run, released when it ends. */
	holder: { key: string; holderId: string } | null;
	sessionId: string | null;
	/** Messages sent mid-turn (see steer). */
	inbox: RunInbox;
}

interface PendingQuestion {
	requestId: string;
	questions: Array<{ question: string }>;
	/** The run that asked — its server is where the answer has to be posted. */
	run: OpenCodeRun;
}

export class OpenCodeEngine implements AIEngine {
	readonly name = 'opencode' as const;
	private _isInitialized = false;
	/**
	 * Every stream running on this instance, keyed by the AbortController its
	 * caller passed to streamQuery. This instance is shared by all chat sessions
	 * of a project, so anything a single stream owns — its session id, its pooled
	 * server, its pool hold — belongs here and not in an instance field. A field
	 * would hold only the most recent stream, and cancelling any chat would then
	 * abort another chat's session and leak the hold of the one it overwrote.
	 */
	private runs = new EngineRuns<OpenCodeRun>();
	/** Pending question requests keyed by tool callID → the asking run's reply target. */
	private pendingQuestions = new Map<string, PendingQuestion>();

	get isInitialized(): boolean {
		return this._isInitialized;
	}

	get isActive(): boolean {
		return this.runs.isActive;
	}

	/**
	 * Initialize this per-project engine instance.
	 * Delegates to the shared client singleton (concurrency-safe).
	 */
	async initialize(): Promise<void> {
		if (this._isInitialized) return;

		await ensureClient();
		this._isInitialized = true;
		debug.log('engine', 'Open Code engine instance initialized (shared client)');
	}

	/**
	 * Cleanup this per-project instance.
	 * Does NOT dispose the shared client — that's handled by disposeOpenCodeClient().
	 */
	async dispose(): Promise<void> {
		// Shutdown/retirement: every run on this instance goes, and each releases
		// its own hold. An instance retired mid-stream still owes the pool those holds;
		// without them the servers it was using would never become reapable.
		await this.stopRuns(this.runs.all());
		this.pendingQuestions.clear();
		this._isInitialized = false;
		debug.log('engine', 'Open Code engine instance disposed');
	}

	async getAvailableModels(): Promise<EngineModel[]> {
		const client = await ensureClient();
		const models = await fetchOpenCodeModels(client);
		if (models.length === 0) {
			throw new Error('Open Code is not configured. Add a provider in Settings → Engines → Open Code.');
		}
		return models;
	}

	/**
	 * Stream a query through Open Code SDK, yielding EngineOutput (unified types)
	 *
	 * Flow: subscribe to events FIRST, then send prompt asynchronously.
	 * This ensures no events are missed between sending and subscribing.
	 */
	async *streamQuery(options: EngineQueryOptions): AsyncGenerator<EngineOutput, void, unknown> {
		const {
			projectPath,
			prompt,
			resume,
			providerSlug,
			modelId,
			abortController
		} = options;

		const controller = abortController || new AbortController();
		const run: OpenCodeRun = {
			controller,
			projectPath,
			server: null,
			holder: null,
			sessionId: null,
			inbox: new RunInbox(),
		};
		this.runs.add(run);

		// Active Profile for this stream. Skills go into the prompt and commands
		// into shared dirs; materialize those first, then bind to the per-Profile
		// server that bakes the rest.
		const profileId = options.mcpContext?.profileId;
		await syncSkills('opencode', profileId);
		await syncEngineArtifacts('opencode', profileId);

		// Bind this stream to the pooled server whose baked config matches the
		// Profile: MCP narrowed to the Profile's connectors (drops excluded EXTERNAL
		// servers) plus the Profile's subagents INLINE — Open Code caches its agent
		// registry from a shared dir at boot, so an isolated server is the only way
		// to scope it. The signature keys the pool: identical scoping reuses one
		// server, different Profiles get isolated servers, concurrently.
		const mcpProfileFilter = artifactFilter(profileId, 'mcp') ?? undefined;
		const subagentFilter = artifactFilter(profileId, 'subagent') ?? undefined;
		// Repository artifacts Open Code doesn't read natively (it reads
		// `.opencode/*` and AGENTS.md itself; `.agents/skills` and `.claude/skills`
		// are off with the user's own skill folders, see server.ts).
		// Project subagents join the inline agents (an installed one wins a slug
		// clash); the approved `.agents/mcp.json` joins MCP via `projectId`.
		const projectBridge = await resolveProjectBridge('opencode', resolveOsPath(projectPath), options.mcpContext?.projectId);
		const inlineAgents = {
			...Object.fromEntries(projectBridge.subagents.map(sub => [sub.slug, {
				description: sub.description || sub.name,
				mode: 'subagent' as const,
				prompt: sub.prompt,
				...(sub.model ? { model: sub.model } : {})
			}])),
			...(await buildOpenCodeInlineAgents(profileId))
		};
		// The pool derives the key from the config it is about to spawn with, so a
		// changed connector set, provider, credential or subagent prompt routes this
		// stream to a server built from it — while any server still serving another
		// stream keeps running until that stream is done. Holding the server by
		// stream id is what makes that safe: a held server is never reaped.
		const holderId = options.mcpContext?.streamId;
		const server = await acquireServer(
			{ mcpProfileFilter, subagentFilter, inlineAgents, gitIdentityEnv: options.gitIdentityEnv, projectId: options.mcpContext?.projectId ?? null },
			holderId
		);
		run.server = server;
		run.holder = holderId ? { key: server.key, holderId } : null;
		const client = server.client;

		// Resolve the permission policy once per stream; the permission event
		// handler enforces it (OpenCode otherwise auto-approves every tool). Tool
		// identity is matched in the canonical `mapToolName` form so a rule like
		// `mcp__server__tool` works across Claude and OpenCode alike.
		const permissions = resolvePermissionsFromDb('opencode', options.mcpContext?.projectId, profileId);

		debug.log('chat', 'Open Code - Stream Query');
		debug.log('chat', { prompt });

		// Set when a provider retry is not worth waiting for (see openCodeRetryGiveUp).
		let giveUpReason: string | null = null;

		try {
			const extractParts = (message: UserMessage) => this.extractPromptParts(message);
			const promptParts = extractParts(prompt);

			// Prompt-scoped engine: the persistent server reads Skills/Commands/
			// Subagents through shared channels it doesn't reliably re-read per turn,
			// so advertise the profile-scoped set PER-SESSION by prepending it as a
			// leading context part each turn (authoritative for synthetic skills;
			// advisory on top of the native command/agent dirs).
			const artifactsContext = buildArtifactsPromptContext('opencode', profileId, projectBridge);
			if (artifactsContext) {
				promptParts.unshift({ type: 'text', text: artifactsContext });
			}
			mergeAdjacentTextParts(promptParts);

			// Create or fork a session
			// When resuming, fork the session to create a new branch
			// (like Claude Code's forkSession: true) so each checkpoint
			// gets its own conversation branch
			let sessionId: string;

			if (resume) {
				try {
					const forkResult = await client.session.fork({
						path: { id: resume },
						query: { directory: projectPath }
					});
					sessionId = forkResult.data?.id || resume;
					debug.log('engine', `Forked Open Code session: ${resume} → ${sessionId}`);
				} catch (forkError) {
					// Fallback to resuming the same session if fork fails
					debug.warn('engine', 'Failed to fork Open Code session, falling back to resume:', forkError);
					sessionId = resume;
				}
			} else {
				const sessionResult = await client.session.create({
					query: { directory: projectPath }
				});
				sessionId = sessionResult.data?.id || crypto.randomUUID();
			}

			run.sessionId = sessionId;

			yield convertSystemInitMessage(sessionId, modelId);
			yield convertStreamStart(sessionId);

			// 1. Subscribe to event stream FIRST (before sending prompt)
			const eventResult = await client.event.subscribe({
				query: { directory: projectPath },
				signal: controller.signal,
				// The SDK's SSE client reconnects forever by default. A dropped
				// connection means the server died or restarted; nothing missed
				// is replayed and a respawned server never saw this session, so a
				// reconnect only leaves the turn hanging. One attempt: a drop ends
				// the stream and the turn reports it (see after the loop).
				sseMaxRetryAttempts: 1
			});

			// 2. Send prompt asynchronously (non-blocking). Disabled tools enforce
			// the deny policy up front (covers read-only + MCP tools that never fire
			// a permission event — see buildOpenCodeToolDisableMap).
			const disabledTools = buildOpenCodeToolDisableMap(permissions);
			// Profile connector scoping (INTERNAL): the shared `clopen-mcp` bridge is
			// all-or-nothing, so disable — for THIS session only (per-prompt `tools`
			// map → concurrency-safe) — the tools of every internal connector the
			// active Profile excludes. External connectors are already absent from
			// this Profile's server (see the pooled server config). No-op when the
			// profile doesn't constrain connectors.
			for (const toolId of getOpenCodeProfileDisabledToolIds(mcpProfileFilter)) {
				disabledTools[toolId] = false;
			}
			const sendPrompt = (parts: unknown[]) => {
				client.session.promptAsync({
					path: { id: sessionId },
					body: {
						parts: parts as any,
						...(providerSlug && modelId ? { model: { providerID: providerSlug, modelID: modelId } } : {}),
						...(Object.keys(disabledTools).length > 0 ? { tools: disabledTools } : {}),
					},
					query: { directory: projectPath },
				}).catch(error => {
					debug.error('engine', 'Open Code promptAsync error:', error);
				});
			};
			sendPrompt(promptParts);

			// A message sent mid-turn (see steer) aborts the session's turn at a step
			// boundary — only the model request it just started — and is prompted to
			// the same session once it is idle, from every finished step. Offered at
			// the turn's end, it is simply prompted next.
			let turnOpen = true;
			let steppingAside = false;
			// The server reports one idle twice (`session.status` idle, then
			// `session.idle`). After a prompt goes out for the next turn, the
			// second report of the last one must not end it: idle counts again
			// once the session is busy with the new prompt.
			let awaitingBusy = false;
			// Assistant messages of turns already ended: a late update to one (the
			// stopped message getting its abort error) belongs to no current turn.
			const endedTurnMessages = new Set<string>();
			// The inbox drops its listeners when it closes with the run.
			run.inbox.onOffer(() => {
				if (!turnOpen || steppingAside) return;
				steppingAside = true;
				void abortServerSession(client, sessionId, projectPath);
			});

			// 3. Process event stream — emit messages progressively (like Claude Code)
			// Each assistant message becomes its own bubble in the UI
			const messageParts = new Map<string, Part[]>();
			const assistantMessages = new Map<string, OCMessage>(); // All tracked assistant messages
			const emittedMessageIds = new Set<string>(); // Already yielded message IDs
			let currentAssistantId: string | null = null; // Currently active assistant message
			let streamingText = '';
			const emittedToolParts = new Set<string>(); // Tool parts already emitted as tool_use
			const completedToolParts = new Set<string>(); // Tool parts whose tool_result was emitted
			const emittedTextParts = new Set<string>(); // Text parts finalized before a tool boundary
			// callID/partId → raw tool name, so a `permission.asked` event (which
			// carries only a callID) can be resolved to the tool being permitted.
			const callIdToTool = new Map<string, string>();
			const emittedReasoningParts = new Set<string>(); // Reasoning parts already flushed
			let reasoningStreamActive = false; // Whether reasoning is currently streaming
			let reasoningText = ''; // Accumulated reasoning text

			// Child session tracking (for Agent tool sub-messages)
			const childSessionToAgentTool = new Map<string, string>(); // child sessionID → agent tool callID
			const childAssistantMessages = new Map<string, OCMessage>(); // child msgID → message
			const childEmittedToolParts = new Set<string>();
			const childCompletedToolParts = new Set<string>();
			const childEmittedReasoningParts = new Set<string>();
			let lastAgentToolCallId: string | null = null;

			/**
			 * Flush active reasoning stream: stop reasoning stream, emit final reasoning message.
			 */
			const flushReasoning = function* (msg: OCMessage) {
				if (!reasoningStreamActive) return;
				yield convertReasoningStreamStop(sessionId);
				reasoningStreamActive = false;
				if (reasoningText) {
					yield convertReasoningMessage(reasoningText, msg, sessionId);
				}
				reasoningText = '';
			};

			/** Finalize text accumulated before an eagerly emitted tool/subtask. */
			const flushPendingText = function* (msgId: string, msg: OCMessage) {
				const parts = messageParts.get(msgId) || [];
				for (const output of convertPendingTextParts(msg, parts, sessionId, emittedTextParts)) {
					yield output;
				}
			};

			/** Parts that still need to be emitted by the message/session finalizer. */
			const getRemainingParts = (msgId: string): Part[] => {
				return (messageParts.get(msgId) || []).filter(part => {
					if (part.type === 'text') return !emittedTextParts.has(part.id);
					if (part.type === 'tool') return !emittedToolParts.has(part.id);
					if (part.type === 'subtask') return !emittedToolParts.has(part.id);
					if (part.type === 'reasoning') return false;
					return true;
				});
			};

			/**
			 * Finalize and yield an assistant message by ID
			 * Emits stop stream event, the assembled message, and restarts stream for next message
			 */
			const finalizeMessage = function* (msgId: string) {
				const msg = assistantMessages.get(msgId);
				if (!msg || emittedMessageIds.has(msgId)) return;

				// Flush any active reasoning before finalizing
				yield* flushReasoning(msg);

				emittedMessageIds.add(msgId);

				// Stop current stream
				yield convertStreamStop(sessionId);

				const remainingParts = getRemainingParts(msgId);

				if (remainingParts.length > 0) {
					const splitMessages = convertAssistantMessages(msg, remainingParts, sessionId);
					for (const m of splitMessages) {
						yield m;
					}
				}

				// Restart stream for the next message
				yield convertStreamStart(sessionId);

				// Reset streaming text for new message
				streamingText = '';
			};

			/**
			 * The session went idle: prompt what was sent meanwhile and keep
			 * streaming (true), or end the stream (false).
			 */
			const takeNext = function* (): Generator<EngineOutput, boolean, unknown> {
				const next = run.inbox.take();
				if (next.length === 0) {
					run.inbox.close();
					return false;
				}
				yield* acceptedEvents(next);
				// A new turn: its result sums its own steps only.
				for (const id of assistantMessages.keys()) endedTurnMessages.add(id);
				assistantMessages.clear();
				currentAssistantId = null;
				streamingText = '';
				reasoningStreamActive = false;
				reasoningText = '';
				turnOpen = true;
				steppingAside = false;
				awaitingBusy = true;
				yield convertStreamStart(sessionId);
				const parts = extractParts(joinDeliveries(next));
				mergeAdjacentTextParts(parts);
				sendPrompt(parts);
				return true;
			};

			// Track whether message.part.delta events are being received.
			// When active, skip delta processing in message.part.updated to prevent duplication.
			let receivedPartDelta = false;

			if (eventResult?.stream) {
				for await (const event of eventResult.stream) {
					if (controller.signal.aborted) break;

					const evt = event as { type: string; properties: Record<string, unknown> };
					debug.log('engine', `[OC] event: ${evt.type}`);

					switch (evt.type) {
						case 'message.updated': {
							const { info } = (event as EventMessageUpdated).properties;
							// Only track assistant messages for our session
							if (info.role === 'assistant' && info.sessionID === sessionId) {
								if (endedTurnMessages.has(info.id)) break;
								// An answer to the new prompt: the session is past the old idle.
								awaitingBusy = false;
								assistantMessages.set(info.id, info);

								// If a NEW assistant message arrives and we had a previous one,
								// finalize the previous message (emit it as a separate bubble)
								if (currentAssistantId && currentAssistantId !== info.id) {
									yield* finalizeMessage(currentAssistantId);
								}
								currentAssistantId = info.id;
							}

							// Track child session assistant messages (for Agent tool sub-messages)
							if (info.role === 'assistant' && info.sessionID !== sessionId && lastAgentToolCallId) {
								if (!childSessionToAgentTool.has(info.sessionID)) {
									childSessionToAgentTool.set(info.sessionID, lastAgentToolCallId);
									debug.log('engine', `[OC] child session detected: ${info.sessionID} → agent tool ${lastAgentToolCallId}`);
								}
								childAssistantMessages.set(info.id, info);
							}
							break;
						}

						case 'message.part.updated': {
							const props = (event as EventMessagePartUpdated).properties;
							const part = props.part;

							debug.log('engine', `[OC] part.updated: type=${part.type}, partId=${part.id}, msgId=${part.messageID}, session=${part.sessionID === sessionId ? 'match' : 'skip'}`);

							// Handle child session parts (sub-agent tool activities)
							if (part.sessionID !== sessionId) {
								const agentCallId = childSessionToAgentTool.get(part.sessionID);
								if (agentCallId && childAssistantMessages.has(part.messageID)) {
									const childMsg = childAssistantMessages.get(part.messageID)!;

									if (part.type === 'tool') {
										const childToolPart = part as ToolPart;
										if (!childEmittedToolParts.has(part.id)) {
											const resolvedInput = getToolInput(childToolPart);
											const hasInput = Object.keys(resolvedInput).length > 0
												|| childToolPart.state.status !== 'pending';
											if (hasInput) {
												childEmittedToolParts.add(part.id);
												yield convertToolUseOnly(childToolPart, childMsg, sessionId, agentCallId);
												if (childToolPart.state.status === 'completed' || childToolPart.state.status === 'error') {
													childCompletedToolParts.add(part.id);
													yield convertToolResultOnly(childToolPart, sessionId, agentCallId);
												}
											}
										} else if (!childCompletedToolParts.has(part.id)) {
											if (childToolPart.state.status === 'completed' || childToolPart.state.status === 'error') {
												childCompletedToolParts.add(part.id);
												yield convertToolResultOnly(childToolPart, sessionId, agentCallId);
											}
										}
									} else if (part.type === 'reasoning') {
										// The sub-agent's thinking belongs to its Agent block. Its
										// deltas never stream (they would land in the main turn's
										// placeholder); the finished part is emitted once, tagged.
										const childReasoning = part as ReasoningPart;
										if (childReasoning.time?.end && childReasoning.text?.trim() && !childEmittedReasoningParts.has(part.id)) {
											childEmittedReasoningParts.add(part.id);
											yield convertReasoningMessage(childReasoning.text, childMsg, sessionId, agentCallId);
										}
									}
								}
								break;
							}

							// Only process parts for tracked assistant messages (skip user message parts)
							if (!assistantMessages.has(part.messageID)) {
								debug.log('engine', `[OC] part.updated: skipped — messageID not in assistantMessages`);
								break;
							}

							// Accumulate parts per message
							const msgId = part.messageID;
							if (endedTurnMessages.has(msgId)) break;
							// Stepping aside for a message sent mid-turn: what the stopped model
							// request was still producing is dropped — a tool call it began comes
							// back aborted with no input. Only results of calls already shown pass.
							if (steppingAside && !(part.type === 'tool' && emittedToolParts.has(part.id))) break;
							if (!messageParts.has(msgId)) {
								messageParts.set(msgId, []);
							}

							const parts = messageParts.get(msgId)!;
							const existingIdx = parts.findIndex(p => p.id === part.id);
							if (existingIdx >= 0) {
								parts[existingIdx] = part;
							} else {
								parts.push(part);
							}

							// Progressive tool rendering: emit tool_use immediately, tool_result when done
							if (part.type === 'tool') {
								const toolPart = part as ToolPart;
								const msg = assistantMessages.get(msgId);

								// Register the tool name against its callID/partId as early as
								// possible (even while pending) so a permission request can be
								// resolved to it before the tool executes.
								if (toolPart.tool) {
									if (toolPart.callID) callIdToTool.set(toolPart.callID, toolPart.tool);
									callIdToTool.set(toolPart.id, toolPart.tool);
								}

								// Flush reasoning before tool rendering to preserve order
								if (msg && reasoningStreamActive) {
									yield* flushReasoning(msg);
								}

								if (msg && !emittedToolParts.has(part.id)) {
									// Only emit tool_use when input is available
									// Pending tools may have empty input ({}) — wait for next update
									const resolvedInput = getToolInput(toolPart);
									const hasInput = Object.keys(resolvedInput).length > 0
										|| toolPart.state.status !== 'pending';

									if (hasInput) {
										emittedToolParts.add(part.id);

										// Track agent tool callID for child session linking
										if (toolPart.tool === 'task') {
											lastAgentToolCallId = toolPart.callID || toolPart.id;
										}

										yield convertStreamStop(sessionId);
										// OpenCode keeps text + tool parts in one assistant message.
										// Materialize the visible text placeholder before the tool
										// can replace it in the frontend.
										yield* flushPendingText(msgId, msg);
										yield convertToolUseOnly(toolPart, msg, sessionId);

										// If already completed on first sight, emit result immediately too
										if (toolPart.state.status === 'completed' || toolPart.state.status === 'error') {
											completedToolParts.add(part.id);
											yield convertToolResultOnly(toolPart, sessionId);
										}

										yield convertStreamStart(sessionId);
										streamingText = '';
									}
								} else if (
									(toolPart.state.status === 'completed' || toolPart.state.status === 'error')
									&& !completedToolParts.has(part.id)
								) {
									// Tool completed later — emit tool_result
									completedToolParts.add(part.id);

									yield convertStreamStop(sessionId);
									yield convertToolResultOnly(toolPart, sessionId);
									yield convertStreamStart(sessionId);
									streamingText = '';
								}

								break;
							}

							// Handle reasoning parts — start reasoning stream (only once per part)
							if (part.type === 'reasoning') {
								if (!reasoningStreamActive && !emittedReasoningParts.has(part.id)) {
									reasoningStreamActive = true;
									reasoningText = '';
									emittedReasoningParts.add(part.id);
									yield convertReasoningStreamStart(sessionId);
									debug.log('engine', `[OC] reasoning stream started for part=${part.id}`);
								}
								break;
							}

							// When a text part appears and reasoning was active, flush reasoning first
							if (part.type === 'text' && reasoningStreamActive) {
								const msg = assistantMessages.get(msgId);
								if (msg) {
									yield* flushReasoning(msg);
								}
							}

							// Handle subtask parts — convert to Agent tool_use for progressive rendering
							if (part.type === 'subtask') {
								const subtaskPart = part as any;
								const msg = assistantMessages.get(msgId);
								if (msg && !emittedToolParts.has(part.id)) {
									emittedToolParts.add(part.id);
									// Track for child session linking
									lastAgentToolCallId = part.id;
									if (reasoningStreamActive) {
										yield* flushReasoning(msg);
									}
									yield convertStreamStop(sessionId);
									yield* flushPendingText(msgId, msg);
									yield convertSubtaskToolUseOnly(subtaskPart, msg, sessionId);
									yield convertStreamStart(sessionId);
									streamingText = '';
								}
								break;
							}

							// Skip non-text/non-reasoning parts (step-start, step-finish, etc.)
							if (part.type !== 'text') {
								debug.log('engine', `[OC] part.updated: skipped non-text type=${part.type}`);
								break;
							}

							// Only stream text for the current active message
							if (msgId !== currentAssistantId) {
								debug.log('engine', `[OC] part.updated: text skipped — msgId=${msgId} !== currentAssistantId=${currentAssistantId}`);
								break;
							}

							// Stream text deltas — skip if message.part.delta events handle it
							// to prevent double-counting the same delta
							if (receivedPartDelta) {
								// message.part.delta handles text streaming — just update accumulated text
								if ((part as any).text) {
									// Sync streamingText with the authoritative accumulated text from the part
									// This handles any drift without emitting duplicate deltas
									streamingText = (part as any).text;
								}
								break;
							}

							const hasDelta = !!(props as any).delta;
							const hasText = !!(part as any).text;
							debug.log('engine', `[OC] text streaming: hasDelta=${hasDelta}, hasText=${hasText}, textLen=${(part as any).text?.length || 0}, streamingTextLen=${streamingText.length}`);

							if ((props as any).delta) {
								streamingText += (props as any).delta;
								yield convertPartialTextDelta((props as any).delta, sessionId);
							} else if ((part as any).text) {
								const newText = (part as any).text;
								if (newText.length > streamingText.length) {
									const diff = newText.slice(streamingText.length);
									streamingText = newText;
									yield convertPartialTextDelta(diff, sessionId);
								}
							}
							break;
						}

						case 'session.idle': {
							// Only handle idle for our session (sub-agent sessions have different IDs)
							const idleProps = (event as EventSessionIdle).properties;
							if (idleProps.sessionID !== sessionId) {
								debug.log('engine', `[OC] session.idle: ignored (session=${idleProps.sessionID}, ours=${sessionId})`);
								break;
							}
							if (awaitingBusy) break;
							// Session finished — flush reasoning and emit the last assistant message
							if (currentAssistantId && !emittedMessageIds.has(currentAssistantId)) {
								// A request stopped for a message sent mid-turn leaves nothing behind.
								const msg = steppingAside ? undefined : assistantMessages.get(currentAssistantId);
								if (msg) {
									// Flush any active reasoning
									yield* flushReasoning(msg);
								}
								yield convertStreamStop(sessionId);
								if (msg) {
									const remainingParts = getRemainingParts(currentAssistantId);
									if (remainingParts.length > 0) {
										const splitMsgs1 = convertAssistantMessages(msg, remainingParts, sessionId);
										for (const m of splitMsgs1) {
											yield m;
										}
									}
								}
								emittedMessageIds.add(currentAssistantId);
							} else {
								yield convertStreamStop(sessionId);
							}

							// Result: the last message decides success/error; billing sums every step of the turn.
							// A turn stopped for a message sent mid-turn did not end: no result.
							turnOpen = false;
							if (currentAssistantId && !steppingAside) {
								const lastMsg = assistantMessages.get(currentAssistantId);
								if (lastMsg && lastMsg.role === 'assistant') {
									yield convertResultMessage(lastMsg, sessionId, [...assistantMessages.values()]);
								}
							}

							if (yield* takeNext()) break;
							return; // Done
						}

						case 'session.status': {
							const statusProps = (event as EventSessionStatus).properties;
							// Only handle status for our session (sub-agent sessions have different IDs)
							if (statusProps.sessionID !== sessionId) break;
							const { status } = statusProps;
							if (status.type === 'busy') awaitingBusy = false;
							if (status.type === 'retry') {
								// A retry that is not worth waiting for ends the turn now
								// (and the server-side session with it — left alone it
								// keeps hitting the provider); any other is shown with
								// its countdown instead of a silent spinner.
								const reason = openCodeRetryGiveUp(status);
								if (reason) {
									giveUpReason = reason;
									await abortServerSession(client, sessionId, projectPath);
									throw new Error(reason);
								}
								yield engineRetryStatus(sessionId, {
									attempt: status.attempt,
									retryAt: status.next,
									error: status.message,
								});
								break;
							}
							if (status.type === 'idle' && !awaitingBusy) {
								// Same as session.idle
								if (currentAssistantId && !emittedMessageIds.has(currentAssistantId)) {
									const msg = steppingAside ? undefined : assistantMessages.get(currentAssistantId);
									if (msg) {
										yield* flushReasoning(msg);
									}
									yield convertStreamStop(sessionId);
									if (msg) {
										const remainingParts = getRemainingParts(currentAssistantId);
										if (remainingParts.length > 0) {
											const splitMsgs2 = convertAssistantMessages(msg, remainingParts, sessionId);
											for (const m of splitMsgs2) {
												yield m;
											}
										}
									}
								} else {
									yield convertStreamStop(sessionId);
								}
								// Same as session.idle: the turn's result, so what it spent is recorded.
								turnOpen = false;
								if (currentAssistantId && !steppingAside) {
									const lastMsg = assistantMessages.get(currentAssistantId);
									if (lastMsg && lastMsg.role === 'assistant') {
										yield convertResultMessage(lastMsg, sessionId, [...assistantMessages.values()]);
									}
								}
								if (yield* takeNext()) break;
								return;
							}
							break;
						}

						// Handle message.part.delta — newer OpenCode servers send text deltas
						// through this event instead of (or alongside) message.part.updated
						// When both fire for the same text, only this handler processes deltas
						case 'message.part.delta': {
							if (steppingAside) break;
							receivedPartDelta = true;
							const deltaProps = evt.properties as {
								sessionID?: string;
								messageID?: string;
								partID?: string;
								field?: string;
								delta?: string;
							};

							// Only process deltas for our session
							if (deltaProps.sessionID !== sessionId) break;
							// Only process deltas for tracked assistant messages
							if (!deltaProps.messageID || !assistantMessages.has(deltaProps.messageID)) break;
							// Only stream for the current active message
							if (deltaProps.messageID !== currentAssistantId) break;
							// Only stream text field deltas
							if (deltaProps.field !== 'text') break;

							// Handle reasoning part deltas — stream as reasoning instead of text
							if (deltaProps.partID && deltaProps.messageID && messageParts.has(deltaProps.messageID)) {
								const knownParts = messageParts.get(deltaProps.messageID)!;
								const knownPart = knownParts.find(p => p.id === deltaProps.partID);
								if (knownPart && knownPart.type === 'reasoning') {
									if (deltaProps.delta) {
										reasoningText += deltaProps.delta;
										yield convertPartialReasoningDelta(deltaProps.delta, sessionId);
									}
									break;
								}
								// Skip other non-text parts (step-start, etc.)
								if (knownPart && knownPart.type !== 'text') {
									break;
								}
							}

							if (deltaProps.delta) {
								debug.log('engine', `[OC] part.delta: field=${deltaProps.field}, deltaLen=${deltaProps.delta.length}`);
								streamingText += deltaProps.delta;

								// Also update the accumulated text in the tracked part
								if (deltaProps.partID && messageParts.has(deltaProps.messageID)) {
									const existingParts = messageParts.get(deltaProps.messageID)!;
									const textPart = existingParts.find(p => p.id === deltaProps.partID && p.type === 'text');
									if (textPart && 'text' in textPart) {
										(textPart as any).text = (textPart as any).text + deltaProps.delta;
									}
								}

								yield convertPartialTextDelta(deltaProps.delta, sessionId);
							}
							break;
						}

						// v2 question event — emitted when the question tool needs user input
						case 'question.asked': {
							const props = evt.properties as {
								id: string;
								sessionID: string;
								questions: Array<{ question: string; header: string; options: Array<{ label: string; description: string }> }>;
								tool?: { messageID: string; callID: string };
							};
							if (props.sessionID !== sessionId) break;
							if (props.tool?.callID) {
								this.pendingQuestions.set(props.tool.callID, {
									requestId: props.id,
									questions: props.questions,
									run,
								});
								debug.log('engine', `[OC] question.asked: stored question ${props.id} for callID ${props.tool.callID}`);
							}
							break;
						}

						// v2 permission event — consult the permission policy, then
						// approve (default) or reject the tool. OpenCode otherwise
						// bypasses every tool permission.
						case 'permission.asked':
						case 'permission.updated': {
							const props = evt.properties as {
								id: string;
								sessionID: string;
								callID?: string;
								type?: string;
							};
							if (props.sessionID !== sessionId) break;
							// Resolve the tool being permitted (callID → tool name captured
							// from the tool-part stream; fall back to the event `type`).
							const rawTool = (props.callID && callIdToTool.get(props.callID)) || props.type;
							const blocked = rawTool ? isOpenCodeToolBlocked(permissions, rawTool) : false;
							if (blocked) {
								debug.log('permissions', `⛔ Blocked tool "${rawTool}" (Clopen permission policy)`);
							}
							this.replyPermission(run, props.id, props.sessionID, blocked ? 'reject' : 'once');
							break;
						}

						case 'session.error': {
							const errorProps = (event as EventSessionError).properties;
							// Only handle errors for our session (sessionID is optional on errors)
							if (errorProps.sessionID && errorProps.sessionID !== sessionId) break;
							// The abort that steps aside for a message sent mid-turn.
							if (steppingAside && (errorProps.error as { name?: string } | undefined)?.name === 'MessageAbortedError') break;
							const errorMsg = formatSessionError(errorProps);
							debug.error('engine', '[OC] session.error:', errorMsg);
							throw new Error(errorMsg);
						}
					}
				}
			}

			// Reaching here means the event stream ENDED without our session going
			// idle — the server closed it (crashed, restarted, was reaped). The
			// turn is not finished and nothing more will arrive, so say so instead
			// of letting it end as an empty success.
			if (!controller.signal.aborted) {
				throw new Error('The connection to the Open Code server closed before the reply finished (the server may have restarted). Send the message again.');
			}

		} catch (error) {
			// A deliberate stop is reported as is, not run through the abort filter.
			if (giveUpReason) throw new Error(giveUpReason);
			handleStreamError(error);
		} finally {
			run.inbox.close();
			// Retire THIS run only — a concurrent stream of another chat session in
			// the same project is still using the instance.
			this.forgetRun(run);
		}
	}

	/** Hand a message sent mid-turn to the run (see streamQuery's takeNext). */
	async steer(owner: AbortController, delivery: SteerDelivery): Promise<boolean> {
		const [run] = this.runs.select(owner);
		return !!run && run.inbox.offer([delivery]);
	}

	/**
	 * Drop a finished run: unregister it, discard the questions only it could
	 * answer, and hand its pooled server back. Until the hold is released the
	 * server is pinned, which is exactly what keeps a settings change from
	 * cutting that turn short.
	 */
	private forgetRun(run: OpenCodeRun): void {
		this.runs.remove(run);
		for (const [callId, pending] of this.pendingQuestions) {
			if (pending.run === run) this.pendingQuestions.delete(callId);
		}
		if (run.holder) {
			releaseServer(run.holder.key, run.holder.holderId);
			run.holder = null;
		}
	}

	/**
	 * Cancel one run — the one whose AbortController is `owner` — or every run
	 * when no owner is given (dispose/shutdown).
	 *
	 * Targeting matters here: an untargeted abort would tear down whichever
	 * session id and hold this instance had on hand, which is another chat's as
	 * soon as two sessions of the project stream at once.
	 */
	async cancel(owner: AbortController): Promise<void> {
		await this.stopRuns(this.runs.select(owner));
	}

	/**
	 * Tear down the given runs. `cancel` passes the one run it was asked to
	 * stop; `dispose` passes them all. Nothing else may reach this.
	 */
	private async stopRuns(targets: OpenCodeRun[]): Promise<void> {
		// 1. FIRST: Abort local stream processing immediately.
		//    This breaks the SSE event stream and causes the for-await loop
		//    in processStream() to throw AbortError, stopping all local processing.
		//    Must happen BEFORE the HTTP call because client.session.abort() can
		//    hang indefinitely if the OpenCode server is busy/unresponsive.
		for (const run of targets) {
			if (!run.controller.signal.aborted) run.controller.abort();
		}

		// 2. THEN: Tell the OpenCode server to stop processing (with timeout).
		//    This is a courtesy cleanup — local processing is already stopped.
		//    The server-side session would otherwise keep running (consuming
		//    LLM API calls and compute resources) until it naturally completes.
		//    The pool hold is still held here on purpose — handing the server back
		//    first could let it be reaped out from under this very call.
		for (const run of targets) {
			const client = run.server?.client ?? getDefaultServer()?.client;
			if (!client || !run.sessionId) continue;
			await abortServerSession(client, run.sessionId, run.projectPath);
		}

		// 3. Retire the runs. Each hands its own pooled server back; a run that
		//    never got as far as binding one simply has nothing to release.
		for (const run of targets) this.forgetRun(run);
	}

	async interrupt(owner: AbortController): Promise<void> {
		// Open Code SDK doesn't have a separate interrupt — use cancel
		await this.stopRuns(this.runs.select(owner));
	}

	/**
	 * Resolve a pending AskUserQuestion by replying via the OpenCode question API.
	 *
	 * Flow:
	 * 1. If a `question.asked` event was received → use stored requestId to reply
	 * 2. Fallback → fetch pending questions from GET /question and match by callID
	 *
	 * The reply is sent to POST /question/{requestID}/reply with answers
	 * ordered by the original questions array.
	 */
	resolveUserAnswer(toolUseId: string, answers: Record<string, string>): boolean {
		const pending = this.pendingQuestions.get(toolUseId);

		if (pending) {
			// Convert Record<questionText, answerLabel> → Array<Array<string>> ordered by questions
			const orderedAnswers = pending.questions.map(q => {
				const answer = answers[q.question];
				return answer ? [answer] : [];
			});
			this.replyToQuestion(pending.run, pending.requestId, orderedAnswers);
			this.pendingQuestions.delete(toolUseId);
			return true;
		}

		// Fallback: fetch pending questions from the API and find matching one
		debug.log('engine', `resolveUserAnswer: No stored question for toolUseId ${toolUseId}, fetching from API...`);
		this.fetchAndReplyToQuestion(toolUseId, answers);
		return true;
	}

	/**
	 * POST /question/{requestID}/reply to send user answers back to the OpenCode server.
	 */
	private replyToQuestion(run: OpenCodeRun | null, requestId: string, orderedAnswers: string[][]): void {
		const server = run?.server ?? getDefaultServer();
		if (!server) {
			debug.warn('engine', 'replyToQuestion: Server URL not available');
			return;
		}

		// The answer must go back to the server that asked. Concurrent streams of
		// one project can sit on different pooled servers (different Profiles), so
		// a shared "current server" would post this reply into the wrong one and
		// leave the asking session waiting forever.
		const dirParam = run?.projectPath ? `?directory=${encodeURIComponent(run.projectPath)}` : '';
		const url = `${server.url}/question/${requestId}/reply${dirParam}`;
		debug.log('engine', `Replying to question ${requestId}:`, orderedAnswers);

		fetch(url, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', ...server.authHeaders },
			body: JSON.stringify({ answers: orderedAnswers }),
		}).then(async res => {
			if (res.ok) {
				debug.log('engine', `Question reply accepted: ${requestId} (${res.status})`);
			} else {
				const body = await res.text().catch(() => '');
				debug.error('engine', `Question reply failed: ${res.status} ${res.statusText}`, body);
			}
		}).catch(error => {
			debug.error('engine', 'Failed to reply to question:', error);
		});
	}

	/**
	 * Fallback: GET /question to list pending questions, find the matching one, and reply.
	 */
	private async fetchAndReplyToQuestion(toolUseId: string, answers: Record<string, string>): Promise<void> {
		// No stored question means no known run — fall back to the single
		// still-running one when there is exactly one, else the shared client.
		const running = this.runs.all();
		const run = running.length === 1 ? running[0] : null;
		const server = run?.server ?? getDefaultServer();
		if (!server) {
			debug.warn('engine', 'fetchAndReplyToQuestion: Server URL not available');
			return;
		}

		try {
			const dirParam = run?.projectPath ? `?directory=${encodeURIComponent(run.projectPath)}` : '';
			const res = await fetch(`${server.url}/question${dirParam}`, { headers: server.authHeaders });
			if (!res.ok) {
				debug.error('engine', `Failed to list pending questions: ${res.status}`);
				return;
			}

			const questions = await res.json() as Array<{
				id: string;
				questions: Array<{ question: string }>;
				tool?: { callID: string };
			}>;

			const matching = questions.find(q => q.tool?.callID === toolUseId);
			if (!matching) {
				debug.warn('engine', 'fetchAndReplyToQuestion: No matching question for toolUseId:', toolUseId);
				return;
			}

			const orderedAnswers = matching.questions.map(q => {
				const answer = answers[q.question];
				return answer ? [answer] : [];
			});
			this.replyToQuestion(run, matching.id, orderedAnswers);
		} catch (error) {
			debug.error('engine', 'Failed to fetch and reply to question:', error);
		}
	}

	/**
	 * Reply to a permission request. `response` is `'once'` to approve (the
	 * default, keeping the session unblocked) or `'reject'` to deny a tool blocked
	 * by the permission policy. Uses direct HTTP since the v1 client may not have
	 * the v2 permission.reply method.
	 */
	private replyPermission(run: OpenCodeRun, permissionId: string, sessionId: string, response: 'once' | 'reject'): void {
		const server = run.server ?? getDefaultServer();
		if (!server) return;
		const verb = response === 'reject' ? 'rejected' : 'approved';

		// Try v2 endpoint first (/permission/{requestID}/reply), fall back to v1
		fetch(`${server.url}/permission/${permissionId}/reply`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', ...server.authHeaders },
			body: JSON.stringify({ reply: response }),
		}).then(res => {
			if (res.ok) {
				debug.log('engine', `[OC] ${verb} permission ${permissionId} (v2)`);
				return;
			}
			// v2 endpoint not available — try v1
			const client = run.server?.client ?? getDefaultServer()?.client;
			if (client) {
				client.postSessionIdPermissionsPermissionId({
					path: { id: sessionId, permissionID: permissionId },
					body: { response },
					...(run.projectPath && { query: { directory: run.projectPath } }),
				}).then(() => {
					debug.log('engine', `[OC] ${verb} permission ${permissionId} (v1)`);
				}).catch(err => {
					debug.error('engine', 'Failed to reply to permission (v1):', err);
				});
			}
		}).catch(error => {
			debug.error('engine', 'Failed to reply to permission:', error);
		});
	}

	/**
	 * Extract prompt parts (text + file attachments) from UserMessage.
	 * Converts unified content blocks to OpenCode FilePartInput format.
	 */
	private extractPromptParts(prompt: UserMessage): Array<
		| { type: 'text'; text: string }
		| { type: 'file'; mime: string; filename?: string; url: string }
	> {
		const parts: Array<
			| { type: 'text'; text: string }
			| { type: 'file'; mime: string; filename?: string; url: string }
		> = [];

		for (const block of prompt.content) {
			if (block.type === 'text') {
				parts.push({ type: 'text', text: block.text });
			} else if (block.type === 'image') {
				parts.push({
					type: 'file',
					mime: block.mediaType,
					url: `data:${block.mediaType};base64,${block.data}`,
				});
			} else if (block.type === 'document') {
				parts.push({
					type: 'file',
					mime: block.mediaType,
					filename: block.title || undefined,
					url: `data:${block.mediaType};base64,${block.data}`,
				});
			}
		}

		if (parts.length === 0) {
			parts.push({ type: 'text', text: '' });
		}
		return parts;
	}

	/**
	 * One-shot structured JSON generation.
	 * Uses the v1 SDK client.session.prompt() (synchronous) with prompt
	 * engineering for JSON output since v1 doesn't support format option.
	 */
	async generateStructured<T = unknown>(options: StructuredGenerationOptions): Promise<T> {
		const {
			prompt,
			providerSlug,
			modelId,
			schema,
			projectPath,
			abortController
		} = options;

		if (!this._isInitialized) {
			await this.initialize();
		}

		const client = await ensureClient();

		// Create a temporary session for this one-shot request. It is TITLED:
		// an untitled session makes Open Code spend a second model call writing
		// one, which for background callers (memory extraction runs after every
		// turn) doubled the requests against the user's provider quota.
		const sessionResult = await client.session.create({
			query: { directory: projectPath },
			body: { title: 'Clopen structured generation' }
		});
		const sessionId = sessionResult.data?.id;
		if (!sessionId) {
			throw new Error('Failed to create OpenCode session');
		}

		const jsonPrompt = buildJsonPrompt(prompt, schema);

		debug.log('engine', `[OC structured] Sending prompt to session ${sessionId}, provider=${providerSlug}, modelId=${modelId}`);

		// The synchronous prompt sits through Open Code's retries without a word,
		// including an hour-long `retry-after`. Watch them, and stop the moment
		// one is not worth waiting for. Whatever ends this call early — a give-up,
		// the caller's abort (memory extraction's deadline), a failure — also
		// stops the server-side session: dropping the HTTP request alone leaves
		// it retrying against the provider in the background.
		let giveUpReason: string | null = null;
		const watch = new AbortController();
		const stopSession = () => abortServerSession(client, sessionId, projectPath);
		const onCallerAbort = () => { void stopSession(); };
		abortController?.signal.addEventListener('abort', onCallerAbort, { once: true });
		await watchSessionRetries(client, sessionId, projectPath, watch.signal, (reason) => {
			giveUpReason = reason;
			void stopSession();
		});

		let response: Awaited<ReturnType<OpencodeClient['session']['prompt']>>;
		try {
			// Use v1 SDK synchronous prompt method — waits for completion
			response = await client.session.prompt({
				path: { id: sessionId },
				body: {
					parts: [{ type: 'text', text: jsonPrompt }],
					...(providerSlug && modelId ? { model: { providerID: providerSlug, modelID: modelId } } : {}),
					tools: {}
				},
				query: { directory: projectPath },
				...(abortController?.signal && { signal: abortController.signal })
			});
		} catch (error) {
			void stopSession();
			if (giveUpReason) throw new Error(giveUpReason);
			throw error;
		} finally {
			watch.abort();
			abortController?.signal.removeEventListener('abort', onCallerAbort);
		}
		if (giveUpReason) throw new Error(giveUpReason);

		const data = response.data;
		if (!data) {
			throw emptyGenerationError('OpenCode', 'no response body');
		}

		// A request the provider refused comes back as a message carrying the
		// error and no parts. Surface the provider's reason — "Free usage limit
		// reached" — rather than a generic "empty response", so callers (the
		// memory queue's provider-limit pause) can tell what happened.
		const infoError = (data.info as { error?: EventSessionError['properties']['error'] } | undefined)?.error;
		if (infoError && (data.parts ?? []).length === 0) {
			throw new Error(formatSessionError({ error: infoError }));
		}

		const parts = data.parts || [];
		debug.log('engine', `[OC structured] Got response with ${parts.length} parts (${parts.map((p: any) => p.type).join(', ')})`);

		// Prefer `text` parts but fall back to `reasoning` parts: some models
		// (notably thinking-heavy ones) emit JSON inside reasoning when tools
		// are disabled and the prompt is short. Both carry a `.text` field.
		const collectText = (type: 'text' | 'reasoning') =>
			parts
				.filter((p: any) => p.type === type && !p.ignored)
				.map((p: any) => p.text || '')
				.join('');

		const textContent = collectText('text');
		const source = textContent || collectText('reasoning');

		if (!source) {
			throw emptyGenerationError('OpenCode', `received parts: ${parts.map((p: any) => p.type).join(', ') || 'none'}`);
		}

		debug.log('engine', `[OC structured] Raw text: ${source.slice(0, 200)}`);

		return extractJson<T>(source);
	}
}
