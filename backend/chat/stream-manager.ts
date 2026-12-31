/**
 * Stream Manager - Background Service for Chat Streams (Optimized)
 *
 * High-performance chat stream manager with:
 * - Event-driven push model (no polling)
 * - Background processing that continues even when browser is closed
 * - Reconnection to active streams after browser refresh
 * - Multiple concurrent streams per session
 */

import { EventEmitter } from 'events';
import { checkEngineSetup } from '../engine/engine-setup';
import type {
	EngineOutput,
	UnifiedMessage,
	UserMessage,
	AssistantMessage,
	ReasoningMessage,
	CompactBoundaryMessage,
	StreamEvent as UnifiedStreamEvent,
	TextDeltaEvent,
	StreamLifecycleEvent,
	SuccessResultEvent,
	ErrorResultEvent,
	SystemInitEvent,
	McpServerStatus,
	NotificationEvent,
	BackgroundWorkEvent,
	BackgroundTaskOutput,
	TrackedBackgroundTask,
	EngineStatusEvent,
	EngineActivityStatus,
	TokenUsage,
	StopReason,
	UserContentBlock,
	StreamRequest,
} from '$shared/types/unified';
import type { EngineType } from '$shared/types/unified';
import type { DatabaseMessage, MessageSnapshot } from '$shared/types/database/schema';
import { initializeProjectEngine, type AIEngine } from '../engine';
import type { SteerDelivery } from '../engine/types';
import { messageQueries, projectQueries, sessionQueries } from '../database/queries';
import { snapshotService } from '../snapshot/snapshot-service';
import { fileWatcher } from '../files/file-watcher';
import { makeScopeKey } from '$shared/utils/workspace-scope';
import { agentProcesses } from '../agent-processes/manager';
import { detachGuidance } from '../agent-processes/launcher';
import { shortenDetachCommand } from '$shared/utils/detach-command';
import { snapshotQueries } from '../database/queries/snapshot-queries';
import { projectContextService, refreshExpiringExternalOAuth } from '../mcp';
import { resolveActiveProfileId } from '../profiles';
import { expandSlashInvocation, requiredSkillsFor } from '../skills';
import { browserMcpControl } from '../preview';
import { extractMessageText } from '../snapshot/helpers';
import { deferEpisodicIngest, ingestTurn } from '../memory/extract';
import { buildMemoryContext, withMemoryContext } from '../memory/context';
import { buildEngineHandoff, resolveBranchEngine, withHandoff } from './engine-handoff';
import { inlineAsFiles, labelAttachments, mentionedSkillSlugs, refusedInline, rememberRefused } from './attachments';
import { resolveResumeSession } from './resume-session';
import { resolveTranscriptAlias, transcriptExists } from '../storage/transcripts';
import { resolveGitEnv } from '$backend/git/identity';
import { debug } from '$shared/utils/logger';
import { moduleSkewMessage } from '$shared/utils/module-skew';
import { attachSubmittedAnswers } from '$shared/utils/ask-user-question';
import { ENGINE_SILENCE_MS, readableProviderError } from '$shared/utils/engine-status';
import { automaticSessionTitle } from '$shared/utils/session-title';
import { DEFAULT_MODEL_ID, DEFAULT_MODEL_NAME } from '$shared/constants/engines';
import { usageService } from '$backend/usage/service';

// ============================================================================
// Types
// ============================================================================

export interface StreamState {
	streamId: string;
	chatSessionId: string;
	projectId?: string;
	projectPath?: string;
	processId: string;
	engine: EngineType;
	accountId?: number;
	/**
	 * Server-trusted id of the requesting user (see StreamRequest). Carried
	 * through so terminal lifecycle events can fan out Web Push to the right
	 * devices without trusting any client-supplied field.
	 */
	requestedByUserId?: string;
	/** Reasoning/thinking level token for this run (native per engine; undefined = engine default). */
	reasoningEffort?: string;
	/** Model the run was started with. A message sent for another cannot join the run. */
	modelId: string;
	/** Profile the session asked for (undefined = the project default). Same rule. */
	profileId?: number | null;
	/**
	 * The user message whose turn is running — what the turn's file changes are
	 * captured against. Moves to a message sent mid-turn once the engine takes
	 * it in (see acceptSteered).
	 */
	turnMessageId?: string;
	/** The Profile resolved for the run (the session's, else the project default). */
	activeProfileId?: number | null;
	/** Messages handed to the engine mid-turn and not taken in yet, by delivery id. */
	steering: Map<string, SteeredMessages>;
	status: 'active' | 'completed' | 'error' | 'cancelled';
	startedAt: Date;
	completedAt?: Date;
	messages: unknown[];
	currentMessage?: UnifiedMessage;
	currentPartialText?: string;
	currentReasoningText?: string;
	/**
	 * Which streamed block `currentPartialText` / `currentReasoningText` belong
	 * to. Bumped on every `start`, so a catch-up snapshot of one block can never
	 * be mistaken for the text of the next.
	 */
	partialBlock?: number;
	reasoningBlock?: number;
	/**
	 * Background work the engine started (see BackgroundWorkEvent): what still
	 * runs, then the last few that ended, so a device can show how they ended.
	 */
	backgroundTasks?: TrackedBackgroundTask[];
	/** Between an engine turn's `result` and the stream's next output. */
	betweenTurns?: boolean;
	/**
	 * Why the turn is not progressing, when it isn't: the engine is retrying a
	 * failed model request, or nothing has come from it for ENGINE_SILENCE_MS.
	 * Null while output flows. Shown on every device through presence.
	 */
	engineStatus?: EngineActivityStatus | null;
	/** Epoch ms of the engine's last output (stream start until the first). */
	lastOutputAt: number;
	/**
	 * Tool calls of this turn still waiting for their result. While any is
	 * open, a quiet engine is running a tool (or waiting on the user's answer),
	 * not failing to answer — so silence is not reported.
	 */
	openToolUses: Set<string>;
	/**
	 * Shell commands and agents of this turn still running in the foreground —
	 * listed with the background work, so every device sees what runs.
	 */
	runningTools?: Map<string, TrackedBackgroundTask>;
	error?: string;
	abortController?: AbortController;
	streamPromise?: Promise<void>;
	/**
	 * The engine instance actually running this stream.
	 *
	 * Pinned rather than looked up by (projectId, engineType), because the cache
	 * behind that lookup is now replaced whenever engine config changes. Looking
	 * it up again would hand back the REPLACEMENT: an instance with no query to
	 * cancel and no pending question to answer, so Stop would do nothing and an
	 * AskUserQuestion answer would go nowhere — and only for users unlucky enough
	 * to have changed a setting while a chat was running.
	 */
	engineInstance?: AIEngine;
	sdkSessionId?: string;
	preStreamSessionId?: string | null;
	/** The transcript actually resumed — differs from `preStreamSessionId` when it was deduplicated. */
	resumeTargetSessionId?: string | null;
	hasCompactBoundary?: boolean;
	eventSeq: number;
	/**
	 * AskUserQuestion answers the user submitted, keyed by tool_use id, held
	 * until the engine's tool_result for that id arrives and they are attached
	 * to it (see attachSubmittedAnswers).
	 */
	submittedAnswers: Map<string, Record<string, string>>;
	/**
	 * What the usage ledger needs to record this stream's turns: the provider
	 * and account the turn ran on, and the engine session it continued.
	 * `resumedFrom` moves to each result's session id, so a second turn in the
	 * same stream is measured against the first.
	 */
	usage?: {
		provider: string;
		accountName: string | null;
		resumedFrom: string | null;
		/** Resumed from a point inside the session (a deduplicated fork) — its totals are not comparable. */
		resumedFromPoint: boolean;
	};
}

/** What one delivery to a running turn carries (see StreamManager.steer). */
export interface SteeredMessages {
	/** The user messages, as they are saved once the engine takes them in. */
	messages: UserMessage[];
	/** The composer's ids for them, so it can let them go once saved. */
	queueIds: string[];
}

/** Messages sent mid-turn, ready to hand to the running turn (see StreamManager.prepareSteer). */
export interface PreparedSteer extends SteeredMessages {
	streamId: string;
	/** The engine prompt for all of them. */
	prompt: UserMessage;
}

/**
 * How the engine gets a message the user sent while it worked: marked as
 * such, with what to do about it said right after it — the last thing the
 * model reads before it answers.
 *
 * Given the message bare, every model but Claude's took it as a new request:
 * answered it and stopped, dropping the task it was in the middle of. Claude
 * Code wraps such a message itself, which is why it alone carried on. A note
 * ahead of the message was not enough for a small model (Copilot's "Auto"
 * picked mai-code-2-flash) behind the turn-start context it used to carry:
 * it answered and stopped. So the message travels alone (see
 * prepareEnginePrompt) and the instruction follows it, on all eight alike.
 */
export function frameSteered(content: UserContentBlock[]): UserContentBlock[] {
	return [
		{ type: 'text', text: '<message-sent-while-you-were-working>' },
		...content,
		{
			type: 'text',
			text:
				'</message-sent-while-you-were-working>\n' +
				'The user sent the message above while you were still working on their earlier request. Address it, then ' +
				'carry on with that request from where you left off, unless the message changes or cancels it. Do not end ' +
				'your turn after answering it while the earlier request is unfinished.'
		}
	];
}

/** Settings a message is sent with that a running turn cannot change. */
export interface TurnSettings {
	engine: EngineType;
	modelId: string;
	accountId?: number;
	reasoningEffort?: string | null;
	profileId?: number | null;
}

/**
 * Whether a message sent with `wanted` can join a turn running with
 * `running`. An unset reasoning level or Profile means "whatever the session
 * has", which is what the running turn already uses.
 */
export function joinsTurn(running: TurnSettings, wanted: TurnSettings): boolean {
	if (running.engine !== wanted.engine || running.modelId !== wanted.modelId) return false;
	if ((running.accountId || 0) !== (wanted.accountId || 0)) return false;
	if (wanted.reasoningEffort !== undefined && (wanted.reasoningEffort ?? undefined) !== (running.reasoningEffort ?? undefined)) return false;
	if (wanted.profileId !== undefined && wanted.profileId !== running.profileId) return false;
	return true;
}

/**
 * Whether the output just processed leaves the turn at a step boundary: every
 * tool call it made has its result (the last one just came in), or the turn
 * has ended. Only there may a message sent meanwhile join it — nothing is
 * running that taking it in could cut short.
 */
export function endsStep(stream: Pick<StreamState, 'openToolUses'>, output: EngineOutput): boolean {
	if (output.type === 'result') return true;
	if (output.type !== 'user' || stream.openToolUses.size > 0) return false;
	return output.content.some((block) => block.type === 'tool_result');
}

/** Whether a running turn sits at a step boundary now: ended, waiting on background work only. */
export function atStepBoundary(stream: Pick<StreamState, 'status' | 'betweenTurns' | 'openToolUses'>): boolean {
	return stream.status === 'active' && !!stream.betweenTurns && stream.openToolUses.size === 0;
}

// ============================================================================
// SDK → Unified Prompt Converter
// ============================================================================

/** Normalize raw UserMessage prompt from WS handler into a validated UserMessage */
function convertRawPromptToUserMessage(rawPrompt: any): UserMessage {
	const content: UserContentBlock[] = Array.isArray(rawPrompt?.content) && rawPrompt.content.length > 0
		? rawPrompt.content as UserContentBlock[]
		: [{ type: 'text', text: '' }];

	// Build engine object from raw prompt
	const rawEngine = rawPrompt?.engine;
	const engineObj = rawEngine && typeof rawEngine === 'object'
		? rawEngine
		: {
			type: rawEngine || 'claude-code',
			provider: '',
			model: {
				id: rawPrompt?.model?.id ?? rawPrompt?.modelId ?? '',
				name: rawPrompt?.model?.name ?? rawPrompt?.modelName ?? '',
			},
			account: { id: rawPrompt?.account?.id ?? 0, name: rawPrompt?.account?.name ?? '' },
		};

	return {
		type: 'user',
		createdAt: rawPrompt?.createdAt || new Date().toISOString(),
		messageId: rawPrompt?.messageId || rawPrompt?.id || crypto.randomUUID(),
		sessionId: null, // User messages from the frontend have no SDK session ID
		parent: {
			messageId: rawPrompt?.parent?.messageId ?? rawPrompt?.parentMessageId ?? null,
			sessionId: rawPrompt?.parent?.sessionId ?? rawPrompt?.parentSessionId ?? null,
			toolUseId: rawPrompt?.parent?.toolUseId ?? rawPrompt?.parentToolUseId ?? null,
		},
		engine: engineObj,
		content,
		synthetic: rawPrompt?.synthetic ?? false,
	};
}

/** Request-level engine context injected into every SDK-emitted message */
interface RequestEngineContext {
	accountId: number;
	accountName: string;
	modelName: string;
	/** Reasoning/thinking level for this turn (native per engine; undefined = no knob). */
	reasoningEffort?: string;
}

/**
 * Enrich a message's engine block with request-level data that SDK adapters
 * cannot know (display-name for the selected account and the human-readable
 * model name). The adapter supplies type/provider/model.id; stream-manager
 * is the single source of truth for the rest.
 */
/** One file's hash pair inside a snapshot's `session_changes` map. */
interface SnapshotChange {
	oldHash?: string;
	newHash?: string;
}

/**
 * Parsed `session_changes`, which is stored as a JSON string. Returns an empty
 * map when the column is absent or unparseable — a snapshot with no recorded
 * changes simply gives the Memory Graph nothing to ingest.
 */
function parseSessionChanges(raw: string | null | undefined): Record<string, SnapshotChange> {
	if (!raw) return {};
	try {
		const parsed = JSON.parse(raw) as Record<string, SnapshotChange>;
		return parsed && typeof parsed === 'object' ? parsed : {};
	} catch {
		return {};
	}
}

/**
 * What actually changed on disk during THIS turn.
 *
 * `session_changes` is cumulative: it records every file that differs from the
 * SESSION's baseline, so it only ever grows as a session runs. Handing it to the
 * Memory Graph as "files changed this turn" was wrong in three ways at once — the
 * extraction prompt described a hundred files as belonging to one turn, the
 * sixty-file cap re-ingested whatever sorted first while genuinely new files fell
 * off the end, and every file in the session was re-upserted every turn, which
 * flattened the reinforcement signal it was supposed to produce.
 *
 * Differencing against the parent snapshot recovers the real delta: a path is in
 * it when its content hash differs from what the previous checkpoint recorded.
 */
function diffSnapshotAgainstParent(snapshot: {
	session_changes?: unknown;
	parent_snapshot_id?: string | null;
}): { changed: string[]; deleted: string[] } {
	const current = parseSessionChanges(snapshot?.session_changes as string | null | undefined);
	const parentId = snapshot?.parent_snapshot_id ?? null;
	const parent = parentId
		? parseSessionChanges(snapshotQueries.getById(parentId)?.session_changes as string | null | undefined)
		: {};

	const changed: string[] = [];
	const deleted: string[] = [];

	for (const [path, entry] of Object.entries(current)) {
		const before = parent[path];
		// Unchanged since the previous checkpoint — it belongs to an earlier turn.
		if (before && before.newHash === entry.newHash) continue;
		// An empty `newHash` is how the snapshot service records a deletion.
		if (!entry.newHash) deleted.push(path);
		else changed.push(path);
	}

	return { changed, deleted };
}

function enrichMessageEngine(
	message: UnifiedMessage,
	ctx: RequestEngineContext,
): UnifiedMessage {
	return {
		...message,
		engine: {
			...message.engine,
			model: {
				...message.engine.model,
				name: ctx.modelName || message.engine.model.name,
			},
			account: {
				id: ctx.accountId || message.engine.account.id,
				name: ctx.accountName || message.engine.account.name,
			},
			// Surface the turn's reasoning level (when the engine exposes one) so it's
			// visible in the Raw Message view. Omitted when there's no knob.
			...(ctx.reasoningEffort !== undefined && { reasoningEffort: ctx.reasoningEffort }),
		},
	};
}

// ============================================================================
// Stream Event Types
// ============================================================================

export type StreamEventType =
	| 'connection'
	| 'message'
	| 'partial'
	| 'notification'
	| 'complete'
	| 'error'
	| 'cancelled';

export interface StreamEvent {
	type: StreamEventType;
	streamId: string;
	processId: string;
	data: any;
	timestamp: string;
	seq: number; // Sequence number for deduplication
}

// ============================================================================
// Stream Manager
// ============================================================================

/**
 * Prepend Clopen's note about the machine the engine works on to its prompt:
 * how to start what must outlive the reply, then what already runs (see
 * AgentProcessManager.promptLines).
 */
export function withEnvironmentNote(prompt: UserMessage, processLines: string[] = []): UserMessage {
	const body = [detachGuidance(), ...(processLines.length > 0 ? ['', ...processLines] : [])].join('\n');
	const note: UserContentBlock = { type: 'text', text: `<clopen-environment>\n${body}\n</clopen-environment>` };
	return { ...prompt, content: [note, ...prompt.content] };
}

/** How many ended background tasks a stream keeps listing. */
const ENDED_BACKGROUND_TASKS_KEPT = 10;

/** The background work an active stream still runs (none once it is over). */
export function runningBackgroundTasks(stream: Pick<StreamState, 'status' | 'backgroundTasks'>): TrackedBackgroundTask[] {
	if (stream.status !== 'active') return [];
	return (stream.backgroundTasks ?? []).filter((task) => task.status === 'running');
}

/**
 * Fold an engine's background list into what the stream tracks. The list is
 * complete: a task missing from it has ended — how, when the engine says.
 * Ended tasks stay listed (the newest few) so every device can show the
 * outcome, and a task that shows up again is running again.
 */
export function mergeBackgroundTasks(
	previous: TrackedBackgroundTask[],
	event: Pick<BackgroundWorkEvent, 'tasks' | 'ended'>,
	now = new Date().toISOString()
): TrackedBackgroundTask[] {
	const live = new Map(event.tasks.map((task) => [task.id, task]));
	const endStatus = new Map((event.ended ?? []).map((end) => [end.id, end.status]));
	const ended: TrackedBackgroundTask[] = [];
	for (const task of previous) {
		if (live.has(task.id)) continue;
		if (task.status !== 'running') {
			ended.push(task);
			continue;
		}
		ended.push({ ...task, status: endStatus.get(task.id) ?? 'completed', endedAt: now });
	}
	const running = event.tasks.map((task): TrackedBackgroundTask => ({ ...task, status: 'running' }));
	return [...running, ...ended.slice(-ENDED_BACKGROUND_TASKS_KEPT)];
}

/**
 * Whether a running turn should now be reported as silent: nothing from the
 * engine for ENGINE_SILENCE_MS. Not while it waits on a tool, the user's
 * answer, or background work (between turns, or any still running — engines
 * that report no turn gap go quiet while they wait on it too) — that quiet is
 * expected — not while an announced
 * retry is still counting down (the silence clock starts at its due time), and
 * not again once it already is.
 */
export function isEngineSilent(
	stream: Pick<StreamState, 'status' | 'betweenTurns' | 'openToolUses' | 'engineStatus' | 'lastOutputAt' | 'backgroundTasks'>,
	now: number
): boolean {
	if (stream.status !== 'active' || stream.betweenTurns || stream.openToolUses.size > 0) return false;
	if (runningBackgroundTasks(stream).length > 0) return false;
	const status = stream.engineStatus;
	if (status?.kind === 'silent') return false;
	const quietFrom = status?.kind === 'retrying'
		? Math.max(status.retryAt ?? stream.lastOutputAt, stream.lastOutputAt)
		: stream.lastOutputAt;
	return now - quietFrom >= ENGINE_SILENCE_MS;
}

class StreamManager extends EventEmitter {
	private activeStreams = new Map<string, StreamState>();
	private sessionStreams = new Map<string, string>(); // composite key -> streamId
	/** Guard against duplicate lifecycle events (e.g. if both inner and outer error paths fire) */
	private lifecycleEmitted = new Set<string>();
	/**
	 * Why new turns are refused right now, or null when they are not: an
	 * update is being installed, or the server is shutting down. Every turn —
	 * the web composer, the message queue, a chat app — starts through
	 * startStream, so this is the one gate.
	 */
	private refusal: string | null = null;

	/** Refuse new turns, saying `reason`, until acceptNewStreams(). */
	refuseNewStreams(reason: string): void {
		this.refusal = reason;
	}

	acceptNewStreams(): void {
		this.refusal = null;
	}

	/**
	 * Stop every running turn the way the Stop button does — the reply so far
	 * is saved, marked interrupted — before the server goes. Bounded: each
	 * cancel already gives its engine five seconds, and a shutdown must not
	 * wait on a stuck one beyond `timeoutMs`.
	 */
	async cancelAllStreams(reason: string, timeoutMs: number): Promise<void> {
		const active = this.getActiveStreams();
		if (active.length === 0) return;
		let timer: ReturnType<typeof setTimeout> | undefined;
		await Promise.race([
			Promise.allSettled(active.map(stream => this.cancelStream(stream.streamId, reason))),
			new Promise<void>(resolve => { timer = setTimeout(resolve, timeoutMs); })
		]);
		if (timer) clearTimeout(timer);
	}

	constructor() {
		super();
		// Increase max listeners for high concurrency
		this.setMaxListeners(1000);

		// MCP browser locks are scoped to a chat session, and every release path
		// runs from this class. Teaching the lock manager how to check liveness
		// closes the gap those paths can't: a tool call that lands after its
		// stream ended used to be able to take a lock nothing would release.
		browserMcpControl.setSessionLivenessProbe((chatSessionId) =>
			this.isChatSessionStreaming(chatSessionId)
		);
	}

	/** Whether any stream for this chat session is still running. */
	private isChatSessionStreaming(chatSessionId: string): boolean {
		for (const stream of this.activeStreams.values()) {
			if (stream.chatSessionId === chatSessionId && stream.status === 'active') return true;
		}
		return false;
	}

	/**
	 * Emit a global lifecycle event when a stream reaches a terminal state.
	 * This event fires regardless of per-connection subscribers.
	 * Used by the WS layer to send cross-project notifications (presence, sound, push).
	 */
	private emitStreamLifecycle(streamState: StreamState, status: 'completed' | 'error' | 'cancelled', reason?: string): void {
		if (this.lifecycleEmitted.has(streamState.streamId)) return;
		this.lifecycleEmitted.add(streamState.streamId);
		this.endRunningTools(streamState);

		this.emit('stream:lifecycle', {
			status,
			streamId: streamState.streamId,
			projectId: streamState.projectId,
			chatSessionId: streamState.chatSessionId,
			requestedByUserId: streamState.requestedByUserId,
			timestamp: (streamState.completedAt || new Date()).toISOString(),
			reason
		});

		// Clean up guard after 60s (no need to keep forever)
		setTimeout(() => this.lifecycleEmitted.delete(streamState.streamId), 60000);
	}

	/**
	 * Start a new background stream
	 */
	async startStream(request: StreamRequest): Promise<string> {
		if (this.refusal) throw new Error(this.refusal);
		const streamId = crypto.randomUUID();
		const processId = crypto.randomUUID();

		// Check if there's already an active stream for this chat session + project
		const sessionKey = this.getSessionKey(request.projectId, request.chatSessionId);
		const existingStreamId = this.sessionStreams.get(sessionKey);
		if (existingStreamId) {
			const existingStream = this.activeStreams.get(existingStreamId);
			if (existingStream && existingStream.status === 'active') {
				if (existingStream.projectId === request.projectId) {
					if (request.engine.type === 'claude-code') {
						// Claude Code: cancel existing stream to prevent message loss from race condition.
						// Claude Code SDK only returns session_id inside yielded messages, so a cancelled
						// stream may never have established a valid session — safe to cancel and restart.
						debug.log('chat', `Cancelling existing active stream ${existingStreamId} before starting new one`);
						await this.cancelStream(existingStreamId);
					} else {
						// Other engines (OpenCode): return existing stream ID (original behavior).
						// OpenCode creates sessions synchronously, so the existing stream is valid.
						return existingStreamId;
					}
				}
			}
		}

		// Initialize stream state
		const streamState: StreamState = {
			streamId,
			chatSessionId: request.chatSessionId,
			projectId: request.projectId,
			projectPath: request.projectPath,
			processId,
			engine: request.engine.type,
			accountId: request.engine.account?.id || undefined,
			requestedByUserId: request.requestedByUserId,
			reasoningEffort: request.reasoningEffort ?? undefined,
			modelId: request.engine.model.id,
			profileId: request.profileId,
			steering: new Map(),
			status: 'active',
			startedAt: new Date(),
			messages: [],
			abortController: new AbortController(),
			eventSeq: 0, // Initialize sequence for deduplication
			submittedAnswers: new Map(),
			lastOutputAt: Date.now(),
			openToolUses: new Set()
		};

		this.activeStreams.set(streamId, streamState);
		this.sessionStreams.set(sessionKey, streamId);
		this.ensureSilenceWatchdog();

		// Save engine+model+account to session for persistence across refresh/switch
		if (request.chatSessionId) {
			try {
				sessionQueries.updateEngineModel(
					request.chatSessionId,
					request.engine.type,
					request.engine.provider,
					request.engine.model.id || DEFAULT_MODEL_ID,
					request.engine.model.name || DEFAULT_MODEL_NAME
				);
				if (request.engine.account.id) {
					sessionQueries.updateAccount(request.chatSessionId, request.engine.account.id, request.engine.account.name || null);
				}
				// Persist the session's explicit profile choice (number or null).
				// `undefined` (older client that doesn't send one) leaves it untouched
				// so the session keeps inheriting the project default.
				if (request.profileId !== undefined) {
					sessionQueries.updateProfile(request.chatSessionId, request.profileId);
				}
				// Persist the reasoning/thinking level (string or null). `undefined`
				// (client didn't send one) leaves the stored value untouched.
				if (request.reasoningEffort !== undefined) {
					sessionQueries.updateReasoning(request.chatSessionId, request.reasoningEffort);
				}
			} catch (error) {
				debug.error('chat', 'Failed to save engine/model to session:', error);
			}
		}

		// Register session -> projectId mapping for MCP context
		if (request.projectId) {
			projectContextService.registerSession(request.chatSessionId, request.projectId);
			// The engine goes with it: the remote HTTP MCP bridge cannot always
			// name the calling stream, and knowing which engine asked is what
			// keeps a fallback from reaching across into another engine's project.
			projectContextService.registerStream(streamId, request.projectId, request.chatSessionId, request.engine.type);
		}
		// Hand the AbortSignal to MCP so tool handlers can fast-fail on
		// cancellation. Without this, the engine subprocess dies on cancel
		// but the in-flight HTTP-MCP tool keeps issuing puppeteer ops —
		// surfacing as "preview keeps moving by itself" after interrupt.
		if (streamState.abortController) {
			projectContextService.registerStreamSignal(streamId, streamState.abortController.signal);
		}

		// Emit connection event immediately
		this.emitStreamEvent(streamState, 'connection', {
			processId,
			timestamp: streamState.startedAt.toISOString()
		});

		// Start background processing
		streamState.streamPromise = this.processStream(streamState, request).catch(error => {
			streamState.status = 'error';
			streamState.error = this.extractErrorDetail(error);
			streamState.completedAt = new Date();

			this.emitStreamEvent(streamState, 'error', {
				processId: streamState.processId,
				error: streamState.error,
				timestamp: streamState.completedAt.toISOString()
			});

			this.emitStreamLifecycle(streamState, 'error');
		});

		// Auto-cleanup after 5 minutes (fallback for completed/error streams)
		setTimeout(() => {
			if (streamState.status !== 'active') {
				this.cleanupStream(streamId);
			}
		}, 5 * 60 * 1000);

		return streamId;
	}

	/**
	 * Follow the engine's background work and whether the stream sits between
	 * turns, announcing every change of the list (presence shows it on every
	 * device). A turn's `result` opens the gap; any output of the next turn
	 * closes it.
	 */
	private trackTurnGap(streamState: StreamState, output: EngineOutput): void {
		if (output.type === 'background_work') {
			streamState.backgroundTasks = mergeBackgroundTasks(streamState.backgroundTasks ?? [], output as BackgroundWorkEvent);
			this.announceBackground(streamState);
		} else if (output.type === 'result') {
			streamState.betweenTurns = true;
		} else if (output.type !== 'rate_limit' && output.type !== 'notification' && output.type !== 'system_init') {
			streamState.betweenTurns = false;
		}
	}

	/**
	 * Follow why the turn is or isn't progressing. A retry event from the
	 * adapter sets the status; any other output means the engine is moving
	 * again and clears it. Tool calls are tracked so the silence watchdog can
	 * tell a quiet engine running a tool from one that is not answering.
	 */
	private trackEngineActivity(streamState: StreamState, output: EngineOutput): void {
		if (output.type === 'engine_status') {
			streamState.lastOutputAt = Date.now();
			this.setEngineStatus(streamState, (output as EngineStatusEvent).status);
			return;
		}
		streamState.lastOutputAt = Date.now();
		if (output.type === 'assistant') {
			for (const block of output.content) {
				if (block.type !== 'tool_use') continue;
				streamState.openToolUses.add(block.id);
				this.trackToolStart(streamState, block);
			}
		} else if (output.type === 'user') {
			for (const block of output.content) {
				if (block.type !== 'tool_result') continue;
				streamState.openToolUses.delete(block.toolUseId);
				this.trackToolEnd(streamState, block.toolUseId);
			}
		} else if (output.type === 'result') {
			// The turn is over; a call that never got a result (a server-side tool
			// the engine resolved itself) must not mute the next turn's watchdog.
			streamState.openToolUses.clear();
			this.endRunningTools(streamState);
		}
		if (streamState.engineStatus) this.setEngineStatus(streamState, null);
	}

	/**
	 * A shell command or agent started: list it while it runs, and let the
	 * agent-process watcher know when a shell command runs (any engine), so it
	 * can find what the command leaves running after it returns.
	 */
	private trackToolStart(streamState: StreamState, block: { id: string; name: string; input?: unknown }): void {
		const input = (block.input ?? {}) as { command?: unknown; description?: unknown; subagentType?: unknown; runInBackground?: unknown };
		const command = typeof input.command === 'string' ? input.command : '';
		const shown = shortenDetachCommand(command);
		const description = typeof input.description === 'string' ? input.description : '';
		if (block.name === 'Bash' && command) {
			agentProcesses.toolStarted({
				chatSessionId: streamState.chatSessionId,
				projectId: streamState.projectId ?? '',
				projectPath: streamState.projectPath ?? '',
				toolUseId: block.id,
				command
			});
		}
		// Launched to the background, the call answers at once: nothing to show.
		if (input.runInBackground) return;
		const kind = block.name === 'Bash' ? 'shell' : block.name === 'Agent' ? 'agent' : null;
		if (!kind || (kind === 'shell' && !command)) return;
		streamState.runningTools ??= new Map();
		streamState.runningTools.set(block.id, {
			id: `tool:${block.id}`,
			kind,
			origin: 'foreground',
			title: description || (kind === 'shell' ? shown : typeof input.subagentType === 'string' ? input.subagentType : 'Agent'),
			...(kind === 'shell' && { command: shown }),
			toolUseId: block.id,
			startedAt: new Date().toISOString(),
			canMoveToBackground: typeof streamState.engineInstance?.moveToBackground === 'function',
			status: 'running'
		});
		this.announceBackground(streamState);
	}

	private trackToolEnd(streamState: StreamState, toolUseId: string): void {
		agentProcesses.toolEnded(toolUseId);
		if (streamState.runningTools?.delete(toolUseId)) this.announceBackground(streamState);
	}

	/** The turn ended (or the stream did): nothing of it runs in the foreground any more. */
	private endRunningTools(streamState: StreamState): void {
		agentProcesses.endSession(streamState.chatSessionId);
		if (streamState.runningTools?.size) {
			streamState.runningTools.clear();
			this.announceBackground(streamState);
		}
	}

	private announceBackground(streamState: StreamState): void {
		this.emit('stream:background', {
			streamId: streamState.streamId,
			chatSessionId: streamState.chatSessionId,
			projectId: streamState.projectId
		});
	}

	/**
	 * Stop the engine's run for this stream without cancelling the stream:
	 * the turn ends as an error, not as a user stop. Bounded like cancelStream,
	 * since an SDK mid-retry may not answer promptly.
	 */
	private async stopEngineRun(streamState: StreamState): Promise<void> {
		const engine = streamState.engineInstance;
		if (!engine || !streamState.abortController) return;
		try {
			await Promise.race([
				engine.cancel(streamState.abortController),
				new Promise<void>(resolve => setTimeout(resolve, 5000))
			]);
		} catch (error) {
			debug.error('chat', 'Error stopping engine run after a final retry (non-fatal):', error);
		}
	}

	private setEngineStatus(streamState: StreamState, status: EngineActivityStatus | null): void {
		streamState.engineStatus = status;
		this.emit('stream:engine-status', {
			streamId: streamState.streamId,
			chatSessionId: streamState.chatSessionId,
			projectId: streamState.projectId,
			status
		});
	}

	/** One timer for every stream; runs only while some stream is active. */
	private silenceTimer: ReturnType<typeof setInterval> | null = null;

	private ensureSilenceWatchdog(): void {
		if (this.silenceTimer) return;
		this.silenceTimer = setInterval(() => this.checkEngineSilence(), 5_000);
		this.silenceTimer.unref?.();
	}

	/**
	 * Report a turn that has produced nothing for ENGINE_SILENCE_MS (see
	 * isEngineSilent). Derived here rather than by adapters so it covers every
	 * engine, including the ones whose SDK retries or hangs without a word.
	 */
	private checkEngineSilence(): void {
		const now = Date.now();
		let active = 0;
		for (const stream of this.activeStreams.values()) {
			if (stream.status !== 'active') continue;
			active++;
			if (isEngineSilent(stream, now)) {
				this.setEngineStatus(stream, { kind: 'silent', since: stream.lastOutputAt });
			}
		}
		if (active === 0 && this.silenceTimer) {
			clearInterval(this.silenceTimer);
			this.silenceTimer = null;
		}
	}

	private emitStreamEvent(streamState: StreamState, type: StreamEventType, data: any): void {
		// Increment sequence number for deduplication
		streamState.eventSeq++;

		// Attach engine type string to event data for frontend routing metadata
		// (stream-level metadata, distinct from message.engine which is the full MessageEngine object)
		if (data && typeof data === 'object') {
			data.engine = streamState.engine;
		}

		const event: StreamEvent = {
			type,
			streamId: streamState.streamId,
			processId: streamState.processId,
			data,
			timestamp: new Date().toISOString(),
			seq: streamState.eventSeq
		};

		// Emit to stream-specific channel only
		// (session channel removed to prevent duplicate dispatches)
		this.emit(`stream:${streamState.streamId}`, event);

		// Messages also go out on one GLOBAL channel, exactly once per message.
		// The per-stream channel above is only heard while some connection has
		// bridged the stream into a room — and a bridge closes with its
		// connection — so anything that must react to a message whether or not
		// a tab is open (a question arriving after the user closed the browser
		// is the whole point of a notification) listens here instead.
		if (type === 'message') {
			this.emit('stream:message', {
				event,
				streamId: streamState.streamId,
				projectId: streamState.projectId,
				chatSessionId: streamState.chatSessionId,
				requestedByUserId: streamState.requestedByUserId
			});
		}
	}

	/**
	 * Subscribe to a stream's events
	 */
	subscribeToStream(streamId: string, handler: (event: StreamEvent) => void): () => void {
		const eventName = `stream:${streamId}`;
		this.on(eventName, handler);

		// Return unsubscribe function
		return () => {
			this.off(eventName, handler);
		};
	}

	/**
	 * Subscribe to a session's events (for reconnection)
	 */
	subscribeToSession(projectId: string | undefined, chatSessionId: string, handler: (event: StreamEvent) => void): () => void {
		const sessionKey = this.getSessionKey(projectId, chatSessionId);
		const eventName = `session:${sessionKey}`;
		this.on(eventName, handler);

		return () => {
			this.off(eventName, handler);
		};
	}

	/**
	 * The prompt the engine gets for a user message — alike for one that starts
	 * a turn and one sent while it runs, so every message reaches every engine
	 * the same way. `carryOver` replays the branch for an engine with no session
	 * to resume. The SAVED message stays as the user wrote it; only this one is
	 * rewritten.
	 */
	private async prepareEnginePrompt(
		userMessage: UserMessage,
		context: { projectPath: string; projectId: string; chatSessionId: string; profileId: ReturnType<typeof resolveActiveProfileId> },
		carryOver?: (prompt: UserMessage) => UserMessage,
		options: { steered?: boolean } = {}
	): Promise<UserMessage> {
		let enginePrompt = userMessage;

		// ── Slash skill expansion ──
		// `/review-pr 123` is resolved HERE, not by the engine. Four of the eight
		// engines have no native command directory at all, so the old per-engine
		// materialization delivered nothing but a name to them; expanding once,
		// centrally, is what makes a slash skill behave the same everywhere and
		// lets `uses:` pull in several skills deterministically. The SAVED user
		// message keeps the `/slug` the user typed — only the engine prompt is
		// rewritten, exactly like the handoff and memory blocks below.
		try {
			const firstText = enginePrompt.content.find(block => block.type === 'text');
			if (firstText?.type === 'text') {
				const expanded = await expandSlashInvocation(firstText.text, { profileId: context.profileId, projectRoot: context.projectPath });
				if (expanded) {
					enginePrompt = {
						...enginePrompt,
						content: enginePrompt.content.map(block =>
							block === firstText ? { ...block, text: expanded.text } : block
						)
					};
					debug.log(
						'chat',
						`Expanded /${expanded.slug} into the agent prompt` +
						(expanded.used.length ? ` (requires: ${expanded.used.join(', ')})` : '')
					);
				}
			}
		} catch (error) {
			// A failed expansion must not block the turn — the engine simply
			// receives the message exactly as the user typed it.
			debug.warn('chat', 'Slash skill expansion failed, sending the message as typed:', error);
		}

		// Every attachment is labelled with its `@N` (saved ones with where
		// they are), so the numbers the user writes mean the same files to the
		// engine. After the slash expansion, which reads the first text block.
		enginePrompt = { ...enginePrompt, content: labelAttachments(enginePrompt.content, context.projectPath) };

		// Skills picked with `@` bring what their `uses:` require, the way
		// a slash invocation does.
		try {
			const required = requiredSkillsFor(mentionedSkillSlugs(enginePrompt.content), context.profileId);
			if (required) enginePrompt = { ...enginePrompt, content: [...enginePrompt.content, { type: 'text', text: required }] };
		} catch (error) {
			debug.warn('chat', 'Resolving what the mentioned skills require failed:', error);
		}

		// Sent mid-turn: framed as such (after the slash expansion, which reads
		// the first text block), and nothing more. The running turn already has
		// the memory and the environment note; repeated here they buried the
		// message and what to do with it under turn-start context.
		if (options.steered) return { ...enginePrompt, content: frameSteered(enginePrompt.content) };

		if (carryOver) enginePrompt = carryOver(enginePrompt);

		// ── Memory Graph injection ──
		// Relevant memories from earlier sessions, retrieved from the user's own
		// words. Done here rather than per adapter so every engine behaves the
		// same, and prepended to the ENGINE prompt only — like the handoff above,
		// `userMessage` stays clean so this never reaches the timeline.
		try {
			// The files this session has been working in are seeds too. A turn whose
			// text carries no retrievable signal — "continue", "fix it" — still has a
			// working set, and that is often the only thing pointing at the memory
			// that matters.
			const anchorPaths = context.chatSessionId
				? Object.keys(
						parseSessionChanges(
							snapshotQueries.getLatestBySessionId(context.chatSessionId)?.session_changes as string | undefined
						)
					).slice(-40)
				: [];

			const memory = buildMemoryContext({
				query: extractMessageText(userMessage),
				projectId: context.projectId,
				sessionId: context.chatSessionId ?? null,
				anchorPaths,
				// So a memory learned in another repository can say which one. Without
				// the name, a travelling insight reads as a claim about the project in
				// front of the agent — which is worse than not surfacing it at all.
				projectNames: new Map(projectQueries.getAll().map(project => [project.id, project.name]))
			});
			if (memory) {
				enginePrompt = withMemoryContext(enginePrompt, memory.text);
				debug.log(
					'memory',
					`Injected ${memory.text.length} chars of memory context (${memory.nodeIds.length} memories):\n${memory.text}`
				);
			}
		} catch (error) {
			debug.warn('memory', 'Memory injection failed, continuing without it:', error);
		}

		// ── Environment note ──
		// Every engine ends what its commands started when its run ends, so a
		// dev server meant to outlive the reply needs `clopen-detach` — and an
		// engine that does not know one already runs starts a second that
		// fails on the same port. So every turn, to every engine alike (after
		// an engine switch the new one has not seen earlier turns' notes), it
		// is told how, and what already runs. Prepended after the memory so it
		// leads the prompt instead of following a long block. Engine prompt
		// only, like the memory.
		enginePrompt = withEnvironmentNote(
			enginePrompt,
			agentProcesses.promptLines(context.projectId, context.chatSessionId)
		);

		return enginePrompt;
	}

	/**
	 * Process stream in background — routes EngineOutput events by type discriminant
	 */
	private async processStream(streamState: StreamState, requestData: StreamRequest): Promise<void> {
		let userMessageId: string | undefined;

		// Launch the pre-edit baseline scan as early as possible so it overlaps with
		// engine initialization. It MUST finish before the engine can write any files
		// (awaited just before streamQuery below) — otherwise early writes would be
		// folded into the baseline and silently dropped from this turn's checkpoint.
		// Re-taken every turn (see SnapshotService.beginTurn): a baseline carried
		// over from the previous turn charged every idle-time change to this one.
		let baselineInitPromise: Promise<void> | null = null;
		if (requestData.projectPath && requestData.projectId && requestData.chatSessionId) {
			baselineInitPromise = snapshotService.beginTurn(
				requestData.projectPath,
				requestData.projectId,
				requestData.chatSessionId
			).catch(err => debug.error('snapshot', 'Failed to begin snapshot turn:', err));
		}
		const stopWatchingFiles = this.watchTurnFiles(streamState.streamId, requestData);

		try {
			const { projectPath, prompt: rawPrompt, chatSessionId, engine: requestEngine } = requestData;

			// Engine context that stream-manager injects into every SDK-emitted message.
			// (SDK adapters cannot know these values; only the request layer can.)
			const engineCtx: RequestEngineContext = {
				accountId: requestEngine.account.id,
				accountName: requestEngine.account.name,
				modelName: requestEngine.model.name,
				reasoningEffort: streamState.reasoningEffort,
			};

			const projectPathExists = projectPath ? await this.existsSync(projectPath) : false;
			if (!projectPath) throw new Error('Project path is required. Please select a valid project directory.');
			if (!projectPathExists) throw new Error(`Project path does not exist: ${projectPath}. Please select a valid project directory.`);

			// Which engine produced the trailing part of this branch. When it differs
			// from the engine the user just picked, the branch's SDK session id
			// belongs to a foreign store and MUST NOT be used as a resume target —
			// the conversation is carried over as prompt content instead (see
			// buildEngineHandoff below). Null means a fresh branch: nothing to hand
			// over, nothing to resume.
			const branchEngine = chatSessionId ? resolveBranchEngine(chatSessionId) : null;
			const engineSwitched = branchEngine !== null && branchEngine !== requestEngine.type;

			// Get resume session ID (branch-aware). The composer names the one its
			// transcript ends on; it only counts when this chat's branch has it
			// (see resolveResumeSession).
			const resumeSessionId = chatSessionId && !engineSwitched
				? resolveResumeSession(chatSessionId, rawPrompt?.parent?.sessionId)
				: undefined;
			streamState.preStreamSessionId = resumeSessionId ?? null;

			// Where that session lives now, and whether it still exists at all.
			// Settings → Storage deduplicates Claude forks (an earlier fork becomes
			// "the later one, cut at this entry") and may delete the transcripts of
			// a slimmed chat. A target that is gone is not resumed — the branch is
			// replayed as prompt content instead, exactly as for an engine switch,
			// so the conversation carries on with its context rather than failing
			// or silently starting blank.
			let engineResume: string | undefined = resumeSessionId;
			let engineResumeAt: string | undefined;
			let resumeLost = false;
			if (resumeSessionId) {
				const alias = resolveTranscriptAlias(requestEngine.type, resumeSessionId);
				if (alias) {
					engineResume = alias.targetSessionId;
					engineResumeAt = alias.resumeAt;
				}
				if (!(await transcriptExists(requestEngine.type, engineResume!, projectPath))) {
					debug.log('chat', `Resume target ${engineResume} is gone; replaying the branch instead`);
					resumeLost = true;
					engineResume = undefined;
					engineResumeAt = undefined;
				}
			}
			streamState.resumeTargetSessionId = engineResume ?? null;
			streamState.usage = {
				provider: requestEngine.provider,
				accountName: requestEngine.account.name || null,
				resumedFrom: engineResume ? resumeSessionId ?? null : null,
				resumedFromPoint: !!engineResumeAt,
			};

			// Convert raw SDK prompt → UserMessage (unified)
			const userMessage = convertRawPromptToUserMessage(rawPrompt);

			// Save user message to DB under the id the composer already shows it
			// with, so its optimistic bubble names a real row from the start.
			const userMessageTimestamp = new Date().toISOString();
			const savedMessage = await this.saveMessage(
				userMessage,
				chatSessionId,
				userMessageTimestamp,
				userMessage.messageId
			);
			userMessageId = savedMessage?.id;
			streamState.turnMessageId = userMessageId;
			if (savedMessage) {
				void this.noteTurnMessage(chatSessionId, savedMessage.id);
				this.emit('session:message-sent', { chatSessionId, content: userMessage.content });
				this.emit('session:turn-started', chatSessionId);
			}

			streamState.messages.push({
				processId: streamState.processId,
				message: userMessage as any,
				timestamp: userMessageTimestamp,
				message_id: savedMessage?.id,
				parent_message_id: savedMessage?.parent_message_id || null
			});

			this.emitStreamEvent(streamState, 'message', {
				processId: streamState.processId,
				message: userMessage,
				timestamp: userMessageTimestamp,
				message_id: savedMessage?.id,
				parent_message_id: savedMessage?.parent_message_id || null
			});

			if ((streamState.status as string) === 'cancelled' || streamState.abortController?.signal.aborted) {
				debug.log('chat', 'Stream cancelled after saving user message, skipping query');
				return;
			}

			let sdkSessionId: string | undefined;
			let lastAssistantTextContent: string | null = null;
			const projectId = streamState.projectId || 'default';

			// Resolve the effective Profile once per stream: the session's explicit
			// choice, else the project's shared default (see backend/profiles). Passed
			// down via mcpContext so the existing per-engine sync + MCP config path
			// scopes artifacts/connectors to the profile's bundle — no new sync path.
			const activeProfileId = resolveActiveProfileId(requestData.profileId, streamState.projectId);
			streamState.activeProfileId = activeProfileId;

			if ((streamState.status as string) === 'cancelled' || streamState.abortController?.signal.aborted) {
				debug.log('chat', 'Stream cancelled before engine initialization, skipping query');
				return;
			}

			// Push back any memory summary parked for this session. Extraction talks to
			// the same engine this stream is about to use, and on a shared-process
			// engine that request would queue against the user's reply.
			if (chatSessionId) deferEpisodicIngest(chatSessionId);

			const engine = await initializeProjectEngine(projectId, requestEngine.type);
			streamState.engineInstance = engine;

			if ((streamState.status as string) === 'cancelled' || streamState.abortController?.signal.aborted) {
				debug.log('chat', 'Stream cancelled during engine initialization, skipping query');
				return;
			}

			// ── Cross-engine handoff ──
			// The user switched engine mid-conversation, so the new engine has no
			// native session to resume. Replay the branch as prompt content. This
			// is prepended to the ENGINE prompt only — `userMessage` (already saved
			// above) stays clean, so the transcript never reaches the timeline.
			let enginePrompt = userMessage;

			// Replays the branch to an engine with no session to resume from: after
			// a switch, a lost transcript, or a retry without inline files (below).
			const carryOverBranch = (prompt: UserMessage, previousEngine: EngineType | null): UserMessage => {
				if (!chatSessionId) return prompt;
				try {
					const handoff = buildEngineHandoff(
						chatSessionId,
						requestEngine.type,
						requestEngine.model.id || '',
						previousEngine,
						projectPath,
						userMessageId
					);
					if (!handoff) return prompt;
					const { turns, clearedToolResults, savedAttachments, droppedAttachments, estimatedTokens } = handoff.stats;
					debug.log(
						'chat',
						`Agent handoff ${previousEngine ?? requestEngine.type} → ${requestEngine.type}: ${turns} turn(s), ~${estimatedTokens} tokens` +
						(clearedToolResults ? `, ${clearedToolResults} tool result(s) cleared` : '') +
						(savedAttachments ? `, ${savedAttachments} attachment(s) handed over as files` : '') +
						(droppedAttachments ? `, ${droppedAttachments} attachment(s) omitted (could not be saved)` : '')
					);
					return withHandoff(prompt, handoff.blocks);
				} catch (error) {
					// A failed handoff must not block the turn — the engine simply
					// starts without carried context.
					debug.error('chat', 'Engine handoff failed, continuing without carried context:', error);
					return prompt;
				}
			};

			enginePrompt = await this.prepareEnginePrompt(
				enginePrompt,
				{ projectPath, projectId, chatSessionId, profileId: activeProfileId },
				engineSwitched || resumeLost
					// Same engine, lost transcript: not a takeover from another engine.
					? (prompt) => carryOverBranch(prompt, engineSwitched ? branchEngine : null)
					: undefined
			);

			// Detect orphaned user messages and prepend context (claude-code only).
			// Same idea as the handoff above but for the in-engine case: messages the
			// engine's own session never saw because an earlier turn was cancelled.
			if (!engineSwitched && !resumeLost && requestEngine.type === 'claude-code' && chatSessionId) {
				try {
					const head = sessionQueries.getHead(chatSessionId);
					if (head) {
						const chain = messageQueries.getPathToRoot(head);
						const previousChain = chain.slice(0, -1);

						if (previousChain.length > 0) {
							let boundaryIndex = -1;
							if (resumeSessionId) {
								for (let i = previousChain.length - 1; i >= 0; i--) {
									try {
										const msg = JSON.parse(previousChain[i].data) as UnifiedMessage;
										if (msg.sessionId === resumeSessionId) {
											boundaryIndex = i;
											break;
										}
									} catch { /* skip unparseable */ }
								}
							}

							const orphanedUserTexts: string[] = [];
							for (let i = boundaryIndex + 1; i < previousChain.length; i++) {
								try {
									const msg = JSON.parse(previousChain[i].data) as UnifiedMessage;
									if (msg.type === 'user') {
											const text = msg.content
												.filter(block => block.type === 'text')
												.map(block => block.text)
												.join('\n');
											if (text.trim()) orphanedUserTexts.push(text.trim());
									}
								} catch { /* skip unparseable */ }
							}

							if (orphanedUserTexts.length > 0) {
								debug.log('chat', `Prepending ${orphanedUserTexts.length} orphaned user message(s) as context`);
								const contextPrefix = [
									'[Previous unprocessed messages from the user:]',
									...orphanedUserTexts.map((text, i) => `${i + 1}. "${text}"`),
									'',
									'[Current message:]'
								].join('\n');

								// On top of the prepared prompt, not the raw message: rebuilding
								// from `userMessage` dropped the memory, the environment note and
								// the expanded skill of exactly the turn that follows a cancel.
								enginePrompt = {
									...enginePrompt,
									content: [
										{ type: 'text' as const, text: contextPrefix },
										...enginePrompt.content,
									],
								};
							}
						}
					}
				} catch (error) {
					debug.error('chat', 'Failed to detect orphaned messages:', error);
				}
			}

			// Guarantee the pre-edit baseline is captured before the engine can write
			// any files (see processStream top). Without this await a fast engine on a
			// large repo could begin editing while the baseline scan is still running.
			if (baselineInitPromise) await baselineInitPromise;

			// Refresh any near-expiry managed MCP OAuth tokens so the engine's
			// (synchronous) MCP config builders below inject a still-valid bearer.
			await refreshExpiringExternalOAuth().catch(error =>
				debug.warn('chat', 'MCP OAuth refresh failed:', error)
			);

			// Refuse to stream an engine that isn't ready and point the user at the
			// exact fix (Stack to install/update, Engines to sign in). Thrown here
			// so the processStream catch surfaces it as a chat error, which the
			// ErrorMessage renderer turns into a one-click action.
			const setupIssue = await checkEngineSetup(requestEngine.type, requestEngine.account.id);
			if (setupIssue) throw new Error(setupIssue.message);

			// Stream EngineOutput events through the engine adapter
			const query = (prompt: UserMessage, resume: string | undefined, resumeAt: string | undefined) => engine.streamQuery({
				projectPath,
				prompt,
				resume,
				...(resumeAt && { resumeAt }),
				providerSlug: requestEngine.provider,
				modelId: requestEngine.model.id,
				...(streamState.reasoningEffort && { reasoningEffort: streamState.reasoningEffort }),
				includePartialMessages: true,
				abortController: streamState.abortController,
				...(requestEngine.account.id !== 0 && { accountId: requestEngine.account.id }),
				...(projectId && chatSessionId && {
					mcpContext: { projectId, chatSessionId, streamId: streamState.streamId, ...(activeProfileId != null && { profileId: activeProfileId }) }
				}),
				// The agent commits as the project's git identity; with none chosen
				// the fragment is empty and git behaves exactly as it did before
				// identities existed.
				...(projectId && { gitIdentityEnv: resolveGitEnv(projectId) }),
			});

			// An engine that turns an inline file away fails the turn before it says
			// anything, even when the shared rule expected it to take the file (a
			// provider nobody measured). The files go again as saved files, which
			// every engine can open — in a fresh engine session, since the refused
			// one keeps the file in its history and would refuse every later turn
			// too, so the branch is carried over the way a switch carries it.
			const promptForQuery = enginePrompt;
			const resetEngineSession = () => {
				sdkSessionId = undefined;
				streamState.sdkSessionId = undefined;
				streamState.resumeTargetSessionId = null;
			};
			const streamIterable = (async function* (): AsyncGenerator<EngineOutput> {
				let answered = false;
				try {
					for await (const output of query(promptForQuery, engineResume, engineResumeAt)) {
						if (output.type === 'assistant' || output.type === 'reasoning' || output.type === 'result') answered = true;
						yield output;
					}
				} catch (error) {
					if (answered || streamState.abortController?.signal.aborted || !refusedInline(error)) throw error;
					const { content, moved } = inlineAsFiles(promptForQuery.content, projectPath, chatSessionId);
					if (moved.length === 0) throw error;
					rememberRefused(requestEngine.type, requestEngine.model.id || '', moved);
					debug.warn('chat', `${requestEngine.type} refused ${moved.join(', ')} inline (${error instanceof Error ? error.message : error}); sending them as saved files`);
					let retryPrompt: UserMessage = { ...promptForQuery, content };
					if (engineResume) retryPrompt = carryOverBranch(retryPrompt, null);
					resetEngineSession();
					yield* query(retryPrompt, undefined, undefined);
				}
			})();

			await projectContextService.runWithContextAsync(
				{ chatSessionId, projectId, streamId: streamState.streamId },
				async () => { for await (const output of streamIterable) {
				if ((streamState.status as string) === 'cancelled' || streamState.abortController?.signal.aborted) {
					break;
				}

				// Every output, not only tool calls: the gap before a call is when an
				// engine that reports commands after the fact actually ran them. This
				// is how a snapshot tells this chat's writes from another chat's in
				// the same folder, for any tool (see snapshot/turn-activity.ts).
				if (chatSessionId) snapshotService.observeEngineOutput(chatSessionId, output);

				this.trackTurnGap(streamState, output);
				this.trackEngineActivity(streamState, output);

				// A retry no attempt can fix (model not on the plan, request
				// rejected, quota used up): stop the engine's run and end the turn
				// with the reason, rather than watching it fail again and again.
				if (output.type === 'engine_status' && output.giveUp) {
					await this.stopEngineRun(streamState);
					throw new Error(output.giveUp);
				}

				// ── Route by type discriminant ──────────────────────────────

				// Extract session ID from first event that has one
				if (!sdkSessionId) {
					const eventSessionId = 'sessionId' in output ? (output as any).sessionId : null;
					if (eventSessionId) {
						sdkSessionId = eventSessionId;
						streamState.sdkSessionId = sdkSessionId;
						if (chatSessionId) {
							try { sessionQueries.updateSessionId(chatSessionId, sdkSessionId!); }
							catch { /* ignore */ }
						}
					}
				}

				// Routed in a function of its own so every case can end with `return`
				// and the step-boundary check below still runs after it.
				await (async () => {
				switch (output.type) {
					// ── System Init ────────────────────────────────────────
					case 'system_init': {
						const initEvent = output as SystemInitEvent;
						// Suppress the toast for "soft" statuses: `pending` (still
						// connecting) and `needs-auth` (server expects OAuth/credentials
						// configured in Library → Integrations). These are not errors — a scary
						// toast for them is confusing. `pending` is the common case since
						// claude-agent-sdk 0.3.282 connects MCP servers in the background.
						const SOFT_STATUSES = new Set<McpServerStatus['status']>(['pending', 'needs-auth']);
						const failedServers = initEvent.mcpServers.filter(
							s => s.status !== 'connected' && !SOFT_STATUSES.has(s.status)
						);
						initEvent.mcpServers
							.filter(s => SOFT_STATUSES.has(s.status))
							.forEach(s => debug.log('mcp', `MCP server "${s.name}" not ready (${s.status}) — suppressing toast`));
						failedServers.forEach(server => {
							debug.warn('mcp', `MCP server connection failed: ${server.name} (${server.status})`);
							this.emitStreamEvent(streamState, 'notification', {
								notification: {
									type: 'warning',
									title: 'MCP Server Connection Failed',
									message: `Failed to connect to MCP server "${server.name}".`,
								},
								timestamp: new Date().toISOString()
							});
						});
						const connected = initEvent.mcpServers.filter(s => s.status === 'connected');
						if (connected.length > 0) {
							debug.log('mcp', `✓ Connected MCP servers: ${connected.map(s => s.name).join(', ')}`);
						}
						return; // Don't save to DB
					}

					// ── Background work (tracked in trackTurnGap) ─────────────
					case 'background_work':
						return;

					// ── A message sent mid-turn reached the engine ────────────
					case 'prompt_accepted':
						await this.acceptSteered(streamState, output.deliveryId);
						return;

					// ── Engine retry status (tracked in trackEngineActivity) ──
					case 'engine_status':
						return;

					// ── Compact Boundary ───────────────────────────────────
					case 'compact_boundary': {
						const boundary = enrichMessageEngine(output, engineCtx) as CompactBoundaryMessage;
						streamState.hasCompactBoundary = true;
						const compactTimestamp = boundary.createdAt;

						let savedCompactId: string | undefined;
						let savedCompactParentId: string | null = null;
						if (chatSessionId) {
							const saved = await this.saveMessage(
								boundary,
								chatSessionId,
								compactTimestamp
							);
							savedCompactId = saved?.id;
							savedCompactParentId = saved?.parent_message_id || null;
						}

						streamState.messages.push({
							processId: streamState.processId,
							message: boundary as any,
							timestamp: compactTimestamp,
							message_id: savedCompactId,
							parent_message_id: savedCompactParentId,
							compactBoundary: {
								trigger: boundary.trigger,
								preTokens: boundary.preTokens
							}
						});

						this.emitStreamEvent(streamState, 'message', {
							processId: streamState.processId,
							message: boundary,
							timestamp: compactTimestamp,
							message_id: savedCompactId,
							parent_message_id: savedCompactParentId
						});
						return;
					}

					// ── Rate Limit ─────────────────────────────────────────
					// The engine says the account is near or at a limit: read its
					// quota now so Usage limits shows it, rather than at the next poll.
					case 'rate_limit': {
						usageService.noteTurnEnded(streamState.engine, streamState.accountId);
						return;
					}

					// ── Notification (e.g. background-task completion) ─────
					case 'notification': {
						const note = output as NotificationEvent;
						this.emitStreamEvent(streamState, 'notification', {
							notification: {
								type: note.level,
								title: note.title,
								message: note.message,
							},
							timestamp: new Date().toISOString()
						});
						return; // transient — don't save to DB
					}

					// ── Result ─────────────────────────────────────────────
					case 'result': {
						this.recordTurnUsage(streamState, output as SuccessResultEvent | ErrorResultEvent);
						if (output.subtype === 'success') {
							const successResult = output as SuccessResultEvent;
							// Backfill stopReason to last assistant message if SDK left it null
							if (successResult.stopReason && chatSessionId) {
								const mapped = this.backfillStopReason(chatSessionId, successResult.stopReason);
								// Re-emit patched assistant message so frontend updates live data
								if (mapped && streamState.currentMessage?.type === 'assistant' && !streamState.currentMessage.stopReason) {
									const patched = { ...streamState.currentMessage, stopReason: mapped } as AssistantMessage;
									streamState.currentMessage = patched;
									// Find the saved message ID from the last emitted assistant
									const lastEntry = [...streamState.messages].reverse()
										.find((m: any) => m.message?.type === 'assistant') as any;
									this.emitStreamEvent(streamState, 'message', {
										processId: streamState.processId,
										message: patched,
										timestamp: patched.createdAt,
										message_id: lastEntry?.message_id ?? undefined,
										parent_message_id: lastEntry?.parent_message_id ?? null
									});
								}
							}
							// Codex and Grok Build emit usage only once per turn (after all
							// items streamed live), so saved assistant rows have
							// usage:null. Backfill the turn's aggregate to every saved
							// assistant without usage so it survives a refresh.
							if (successResult.usage && (streamState.engine === 'codex' || streamState.engine === 'grok-build')) {
								this.backfillUsageForStream(streamState, successResult.usage);
							}
						} else {
							const errResult = output as ErrorResultEvent;
							if (errResult.errors?.length) {
								debug.warn('chat', `SDK result error: ${errResult.subtype}`, errResult.errors);
							}
						}
						return; // Don't save to DB
					}

					// ── Stream Events (deltas, start/stop) ────────────────
					case 'stream_event': {
						const streamEvt = output as UnifiedStreamEvent;

						// Partials carry the DELTA, not the text so far. Re-sending the
						// whole accumulated text on every token made a turn cost the sum
						// of all its prefixes — quadratic in its length, ~115× the text
						// itself on real chats. `offset` (the length before this delta)
						// and `block` let a client that joins mid-block or misses a frame
						// tell exactly what it has and resync instead of guessing; `end`
						// still carries the full text once, as the reconciliation point.
						if (streamEvt.event === 'start') {
							const lifecycle = streamEvt as StreamLifecycleEvent;
							let block: number;
							if (lifecycle.reasoning) {
								streamState.currentReasoningText = '';
								block = streamState.reasoningBlock = (streamState.reasoningBlock ?? 0) + 1;
							} else {
								streamState.currentPartialText = '';
								block = streamState.partialBlock = (streamState.partialBlock ?? 0) + 1;
							}
							this.emitStreamEvent(streamState, 'partial', {
								processId: streamState.processId,
								eventType: 'start',
								block,
								offset: 0,
								deltaText: '',
								...(lifecycle.reasoning && { reasoning: true }),
								timestamp: new Date().toISOString()
							});
						} else if (streamEvt.event === 'delta') {
							const delta = streamEvt as TextDeltaEvent;
							if (delta.reasoning) {
								const before = streamState.currentReasoningText || '';
								streamState.currentReasoningText = before + delta.text;
								this.emitStreamEvent(streamState, 'partial', {
									processId: streamState.processId,
									eventType: 'update',
									block: streamState.reasoningBlock ?? 0,
									offset: before.length,
									deltaText: delta.text,
									reasoning: true,
									timestamp: new Date().toISOString()
								});
							} else {
								const before = streamState.currentPartialText || '';
								streamState.currentPartialText = before + delta.text;
								this.emitStreamEvent(streamState, 'partial', {
									processId: streamState.processId,
									eventType: 'update',
									block: streamState.partialBlock ?? 0,
									offset: before.length,
									deltaText: delta.text,
									timestamp: new Date().toISOString()
								});
							}
						} else if (streamEvt.event === 'stop') {
							// `end` re-sends a block's full text once, as the reconciliation
							// point. Only for a block still being streamed: once its saved
							// message has gone out (which clears the text below), the block is
							// settled and an `end` for it could only bring a stale copy back.
							// A reasoning stop never ends the text block.
							const lifecycle = streamEvt as StreamLifecycleEvent;
							if (lifecycle.reasoning) {
								if (streamState.currentReasoningText) {
									this.emitStreamEvent(streamState, 'partial', {
										processId: streamState.processId,
										eventType: 'end',
										block: streamState.reasoningBlock ?? 0,
										partialText: streamState.currentReasoningText,
										deltaText: '',
										reasoning: true,
										timestamp: new Date().toISOString()
									});
								}
								streamState.currentReasoningText = '';
							} else if (streamState.currentPartialText) {
								this.emitStreamEvent(streamState, 'partial', {
									processId: streamState.processId,
									eventType: 'end',
									block: streamState.partialBlock ?? 0,
									partialText: streamState.currentPartialText,
									deltaText: '',
									timestamp: new Date().toISOString()
								});
							}
						}
						return;
					}

					// ── Reasoning Message ──────────────────────────────────
					case 'reasoning': {
						const reasoning = enrichMessageEngine(output, engineCtx) as ReasoningMessage;
						// Only a root message settles the root's live text — a sub-agent's
						// (parent-tagged) one finishing must not wipe the main turn's partial.
						if (!reasoning.parent.toolUseId) streamState.currentReasoningText = undefined;

						const reasoningTimestamp = reasoning.createdAt;
						let savedReasoningId: string | undefined;
						let savedReasoningParentId: string | null = null;
						if (chatSessionId) {
							const saved = await this.saveMessage(
								reasoning,
								chatSessionId,
								reasoningTimestamp
							);
							savedReasoningId = saved?.id;
							savedReasoningParentId = saved?.parent_message_id || null;
						}

						this.emitStreamEvent(streamState, 'message', {
							processId: streamState.processId,
							message: reasoning,
							timestamp: reasoningTimestamp,
							message_id: savedReasoningId,
							parent_message_id: savedReasoningParentId
						});
						return;
					}

					// ── Assistant Message ──────────────────────────────────
					case 'assistant': {
						const assistantMsg = enrichMessageEngine(output, engineCtx) as AssistantMessage;

						// Deduplicate consecutive identical assistant messages
						const currentText = assistantMsg.content
							.filter(c => c.type === 'text')
							.map(c => (c as any).text as string)
							.join('');
						if (currentText && currentText === lastAssistantTextContent) {
							debug.warn('chat', 'Skipping duplicate consecutive assistant message');
							return;
						}
						if (currentText) lastAssistantTextContent = currentText;

						const usage = assistantMsg.usage;
						const messageTimestamp = assistantMsg.createdAt;

						// The text this message settles stops being "live" before it is
						// saved, so a catch-up snapshot can never carry text whose saved
						// message a reloaded transcript already shows. Only a root message
						// settles the root's live text — a sub-agent's (parent-tagged) one
						// finishing must not wipe the main turn's partial.
						if (!assistantMsg.parent.toolUseId) streamState.currentPartialText = undefined;

						let savedMsgId: string | undefined;
						let savedParentId: string | null = null;
						if (chatSessionId) {
							const saved = await this.saveMessage(
								assistantMsg,
								chatSessionId,
								messageTimestamp
							);
							savedMsgId = saved?.id;
							savedParentId = saved?.parent_message_id || null;
						}

						streamState.messages.push({
							processId: streamState.processId,
							message: assistantMsg as any,
							usage: usage as any,
							timestamp: messageTimestamp,
							message_id: savedMsgId,
							parent_message_id: savedParentId
						});

						streamState.currentMessage = assistantMsg;

						this.emitStreamEvent(streamState, 'message', {
							processId: streamState.processId,
							message: assistantMsg,
							usage,
							timestamp: messageTimestamp,
							message_id: savedMsgId,
							parent_message_id: savedParentId
						});
						return;
					}

					// ── User Message (tool results from SDK) ───────────────
					case 'user': {
						const userMsg = enrichMessageEngine(output, engineCtx) as UserMessage;
						lastAssistantTextContent = null; // Reset dedup tracker
						attachSubmittedAnswers(userMsg, streamState.submittedAnswers);

						const messageTimestamp = userMsg.createdAt;
						let savedMsgId: string | undefined;
						let savedParentId: string | null = null;
						if (chatSessionId) {
							const saved = await this.saveMessage(
								userMsg,
								chatSessionId,
								messageTimestamp
							);
							savedMsgId = saved?.id;
							savedParentId = saved?.parent_message_id || null;
						}

						streamState.messages.push({
							processId: streamState.processId,
							message: userMsg as any,
							timestamp: messageTimestamp,
							message_id: savedMsgId,
							parent_message_id: savedParentId
						});

						streamState.currentMessage = userMsg;

						this.emitStreamEvent(streamState, 'message', {
							processId: streamState.processId,
							message: userMsg,
							timestamp: messageTimestamp,
							message_id: savedMsgId,
							parent_message_id: savedParentId
						});
						return;
					}

					default:
						debug.log('chat', `[SM] Skipping unknown EngineOutput type: ${(output as any).type}`);
						return;
				}
				})();

				// Every tool call of the turn has its result, or the turn ended: what
				// the user sent meanwhile may join it now (see backend/ws/chat/composer).
				// Awaited before the next output is read, so a run that ends here
				// still takes what was handed over.
				if (streamState.status === 'active' && endsStep(streamState, output)) {
					await this.stepBoundaryHandler?.(streamState);
				}
			} }); // end runWithContextAsync + for await

			if (streamState.status === 'active') {
				streamState.status = 'completed';
				streamState.completedAt = new Date();

				this.emitStreamEvent(streamState, 'complete', {
					processId: streamState.processId,
					timestamp: streamState.completedAt.toISOString()
				});
				this.emitStreamLifecycle(streamState, 'completed');
			}

			if (chatSessionId) {
				browserMcpControl.releaseSession(chatSessionId);
				debug.log('mcp', `✅ Auto-released MCP tabs for session ${chatSessionId.slice(0, 8)} on stream completion`);
			}

		} catch (error) {
			if (streamState.status !== 'cancelled') {
				streamState.status = 'error';
				streamState.error = this.extractErrorDetail(error);
				streamState.completedAt = new Date();

				const errorTimestamp = streamState.completedAt.toISOString();

				// Build a synthetic error assistant message (unified type)
				const errorAssistantMsg: AssistantMessage = {
					type: 'assistant',
					createdAt: errorTimestamp,
					messageId: crypto.randomUUID(),
					sessionId: streamState.sdkSessionId || null,
					parent: { messageId: null, sessionId: null, toolUseId: null },
					engine: { type: streamState.engine, provider: '', model: { id: '', name: '' }, account: { id: 0, name: '' } },
					content: [{ type: 'text', text: `**Error:** ${streamState.error}` }],
					stopReason: null,
					usage: null,
				};

				let savedErrorMsgId: string | undefined;
				let savedErrorParentId: string | null = null;
				if (requestData.chatSessionId) {
					const saved = await this.saveMessage(
						errorAssistantMsg,
						requestData.chatSessionId,
						errorTimestamp
					);
					savedErrorMsgId = saved?.id;
					savedErrorParentId = saved?.parent_message_id || null;
				}

				this.emitStreamEvent(streamState, 'message', {
					processId: streamState.processId,
					message: errorAssistantMsg,
					timestamp: errorTimestamp,
					message_id: savedErrorMsgId,
					parent_message_id: savedErrorParentId,
				});

				this.emitStreamEvent(streamState, 'error', {
					processId: streamState.processId,
					error: streamState.error,
					timestamp: errorTimestamp
				});

				this.emitStreamLifecycle(streamState, 'error');
			}

			if (requestData.chatSessionId) {
				browserMcpControl.releaseSession(requestData.chatSessionId);
				debug.log('mcp', `✅ Auto-released MCP tabs for session ${requestData.chatSessionId.slice(0, 8)} on stream error`);
			}
		} finally {
			const { projectPath, projectId, chatSessionId } = requestData;
			// The turn's own message — or the last one the engine took in mid-turn.
			const snapshotMessageId = streamState.turnMessageId;
			streamState.steering.clear();
			if (projectPath && projectId && chatSessionId && snapshotMessageId) {
				this.settleTurn(
					snapshotService.captureSnapshot(projectPath, projectId, chatSessionId, snapshotMessageId),
					{ projectPath, projectId, chatSessionId, messageId: snapshotMessageId },
					stopWatchingFiles
				);
			} else {
				stopWatchingFiles();
				// No user message was saved, so there is nothing to capture against —
				// but the turn was opened and must not stay "running".
				if (chatSessionId) void snapshotService.endTurn(chatSessionId);
			}
		}
	}

	/**
	 * Keep the workspace's files watched for as long as a turn runs, whatever is
	 * on screen. What a running turn changed is read from the watcher, and the
	 * panels only hold one while they are open — with just the chat on screen
	 * (every phone) nothing would be reported until the turn ends.
	 */
	private watchTurnFiles(streamId: string, requestData: StreamRequest): () => void {
		const { projectPath, projectId, chatSessionId } = requestData;
		if (!projectPath || !projectId || !chatSessionId) return () => {};
		const viewer = `turn:${streamId}`;
		const scopeKey = makeScopeKey(projectId, sessionQueries.getById(chatSessionId)?.worktree_id);
		const started = fileWatcher.addViewer(viewer, scopeKey, projectPath);
		return () => void started.finally(() => fileWatcher.removeViewer(viewer, scopeKey));
	}

	/**
	 * What a turn changed on disk, once captured: announced, and fed to the
	 * Memory Graph against the message the turn answered.
	 *
	 * The Memory Graph is fed from the SNAPSHOT rather than from tool calls.
	 * The snapshot is a gitignore-aware disk diff, so it also catches files
	 * rewritten through Bash, a codemod or a formatter — none of which appear
	 * as an Edit/Write tool call. Passing the snapshot straight in leaves the
	 * `snapshot:captured` broadcast payload (a WS schema) untouched.
	 *
	 * Ingestion is attached with `finally`, NOT with `then`, and that is the
	 * difference between losing a conversation and losing a file list. A
	 * snapshot can fail for reasons the transcript has no stake in — a
	 * permission error, a path that vanished mid-turn, a repository that grew
	 * past a limit — and hanging the only write path in the feature off its
	 * success meant one of those quietly cost the turn's memories entirely.
	 * The code can be re-read next turn; the conversation happened once.
	 */
	private settleTurn(
		capture: Promise<MessageSnapshot>,
		turn: { projectPath: string; projectId: string; chatSessionId: string; messageId: string },
		onCaptured?: () => void
	): void {
		const { projectPath, projectId, chatSessionId, messageId } = turn;
		capture
			.finally(() => onCaptured?.())
			.then(snapshot => {
				debug.log('chat', `Turn snapshot captured for message: ${messageId}`);
				this.emit('snapshot:captured', { projectId, chatSessionId });
				return snapshot ? diffSnapshotAgainstParent(snapshot) : null;
			})
			.catch(err => {
				debug.error('chat', 'Failed to capture turn snapshot:', err);
				return null;
			})
			.then(delta => {
				ingestTurn({
					projectId,
					projectPath,
					sessionId: chatSessionId,
					userMessageId: messageId,
					changedPaths: delta?.changed ?? [],
					deletedPaths: delta?.deleted ?? []
				});
			});
	}

	/**
	 * Called at every step boundary of a running turn (see endsStep): the
	 * composer hands over what the user sent meanwhile. Set once, by the
	 * composer; awaited before the turn's next output is read.
	 */
	private stepBoundaryHandler: ((stream: StreamState) => Promise<void>) | null = null;

	onStepBoundary(handler: (stream: StreamState) => Promise<void>): void {
		this.stepBoundaryHandler = handler;
	}

	/** Whether the stream sits at a step boundary right now (see atStepBoundary). */
	isAtStepBoundary(streamId: string): boolean {
		const stream = this.activeStreams.get(streamId);
		return !!stream && atStepBoundary(stream);
	}

	/**
	 * Get messages the user sent while the turn runs ready to hand to its
	 * engine: prepared like any message that starts a turn, as one prompt, and
	 * framed as sent mid-task (see frameSteered). Done ahead of the step
	 * boundary (see composer), so that handing it over there is immediate —
	 * the model starts its next request right after the tool results, and
	 * every moment spent preparing then is a moment it may start another tool.
	 * Null when the stream is no longer running.
	 */
	async prepareSteer(streamId: string, items: Array<{ queueId: string; request: StreamRequest }>): Promise<PreparedSteer | null> {
		const stream = this.activeStreams.get(streamId);
		if (!stream || stream.status !== 'active' || !stream.projectPath || items.length === 0) return null;

		// Placed where the engine takes them in, not where they were written: the
		// branch has moved on since, so the parent is whatever is HEAD then.
		const messages = items.map((item) => convertRawPromptToUserMessage({
			...item.request.prompt,
			parent: { messageId: null, sessionId: null, toolUseId: null }
		}));
		const [first, ...rest] = messages;
		const joined: UserMessage = rest.length === 0
			? first
			: { ...first, content: messages.flatMap((message, index) => index === 0 ? message.content : [{ type: 'text' as const, text: '\n\n' }, ...message.content]) };

		const prompt = await this.prepareEnginePrompt(joined, {
			projectPath: stream.projectPath,
			projectId: stream.projectId || 'default',
			chatSessionId: stream.chatSessionId,
			profileId: stream.activeProfileId ?? null
		}, undefined, { steered: true });
		return { streamId, queueIds: items.map((item) => item.queueId), messages, prompt };
	}

	/** So a server that dies mid-turn can still record what the turn changed. */
	private noteTurnMessage(chatSessionId: string, messageId: string): Promise<void> {
		return snapshotService.noteTurnMessage(chatSessionId, messageId)
			.catch((error) => debug.warn('snapshot', 'Could not note the running turn\'s message:', error));
	}

	/**
	 * Hand prepared messages to the running turn's engine (see AIEngine.steer).
	 * The caller does so at a step boundary only. They are saved to the chat
	 * once the engine takes them in (acceptSteered). False when the run no
	 * longer takes input: nothing was handed over.
	 */
	async steer(prepared: PreparedSteer): Promise<boolean> {
		const stream = this.activeStreams.get(prepared.streamId);
		const engine = stream?.engineInstance;
		if (!stream || stream.status !== 'active' || !engine || !stream.abortController) return false;

		const delivery: SteerDelivery = { id: crypto.randomUUID(), prompt: prepared.prompt };
		stream.steering.set(delivery.id, { messages: prepared.messages, queueIds: prepared.queueIds });
		let taken = false;
		try {
			taken = await engine.steer(stream.abortController, delivery);
		} catch (error) {
			debug.error('chat', `Handing a message to the running ${stream.engine} turn failed:`, error);
		}
		if (!taken) stream.steering.delete(delivery.id);
		debug.log('chat', `Steer ${delivery.id} (${prepared.messages.length} message(s)) → ${stream.engine}: ${taken ? 'handed over' : 'not taken, sent as the next turn'}`);
		return taken;
	}

	/**
	 * End a running turn at a step boundary so the message waiting next — sent
	 * with another engine, model, account, reasoning level or Profile, which a
	 * running turn cannot change — starts a turn of its own. The turn ends as
	 * completed, which is what starts the next message (see composer).
	 */
	async endTurnForNext(streamId: string): Promise<void> {
		const stream = this.activeStreams.get(streamId);
		if (!stream || stream.status !== 'active') return;
		debug.log('chat', `Ending turn ${streamId} at a step boundary: the next message asks for other settings`);
		await this.stopEngineRun(stream);
	}

	/**
	 * The engine took in messages sent mid-turn: save them where the
	 * conversation is now, and start a new checkpoint at them — what the turn
	 * changed so far belongs to the message it answered until here.
	 */
	private async acceptSteered(streamState: StreamState, deliveryId: string): Promise<void> {
		const steered = streamState.steering.get(deliveryId);
		if (!steered) {
			debug.warn('chat', `Engine took in delivery ${deliveryId}, which this stream does not hold`);
			return;
		}
		streamState.steering.delete(deliveryId);
		const { chatSessionId, projectId, projectPath } = streamState;

		const previous = streamState.turnMessageId;
		if (projectPath && projectId && previous) {
			this.settleTurn(
				snapshotService.splitTurn(projectPath, projectId, chatSessionId, previous),
				{ projectPath, projectId, chatSessionId, messageId: previous }
			);
		}

		// Text left streaming belongs to a model request the engine dropped to
		// take the message in; what it finished is already saved.
		streamState.currentPartialText = undefined;
		streamState.currentReasoningText = undefined;

		for (const message of steered.messages) {
			const timestamp = new Date().toISOString();
			const placed: UserMessage = { ...message, createdAt: timestamp };
			const saved = await this.saveMessage(placed, chatSessionId, timestamp, message.messageId);
			if (saved) {
				streamState.turnMessageId = saved.id;
				void this.noteTurnMessage(chatSessionId, saved.id);
				this.emit('session:message-sent', { chatSessionId, content: placed.content });
			}
			const entry = {
				processId: streamState.processId,
				message: placed,
				timestamp,
				message_id: saved?.id,
				parent_message_id: saved?.parent_message_id || null
			};
			streamState.messages.push(entry);
			this.emitStreamEvent(streamState, 'message', { ...entry });
		}
		this.emit('session:turn-started', chatSessionId);
		this.emit('stream:prompt-accepted', {
			streamId: streamState.streamId,
			chatSessionId,
			projectId,
			queueIds: steered.queueIds
		});
	}

	/**
	 * Get stream state by ID
	 */
	getStream(streamId: string): StreamState | undefined {
		return this.activeStreams.get(streamId);
	}

	/**
	 * Get active stream for a chat session
	 */
	getSessionStream(chatSessionId: string, projectId?: string): StreamState | undefined {
		if (projectId) {
			const sessionKey = this.getSessionKey(projectId, chatSessionId);
			const streamIdWithProject = this.sessionStreams.get(sessionKey);
			if (streamIdWithProject) {
				const stream = this.activeStreams.get(streamIdWithProject);
				if (stream) return stream;
			}
		}

		// Legacy fallback
		const streamId = this.sessionStreams.get(chatSessionId);
		if (!streamId) return undefined;
		return this.activeStreams.get(streamId);
	}

	/**
	 * Generate session key
	 */
	private getSessionKey(projectId: string | undefined, chatSessionId: string): string {
		return projectId ? `${projectId}-${chatSessionId}` : chatSessionId;
	}

	/**
	 * The running background task `taskId` of a session's active stream, with
	 * the engine running it — or null when there is no such task.
	 */
	private findRunningBackgroundTask(chatSessionId: string, projectId: string | undefined, taskId: string) {
		const streamState = this.getSessionStream(chatSessionId, projectId);
		if (!streamState) return null;
		const task = runningBackgroundTasks(streamState).find((t) => t.id === taskId);
		const engine = streamState.engineInstance;
		if (!task || !engine || !streamState.abortController) return null;
		return { task, engine, owner: streamState.abortController };
	}

	/** The latest output of one background task of a session's running stream. */
	async readBackgroundOutput(chatSessionId: string, projectId: string | undefined, taskId: string): Promise<BackgroundTaskOutput | null> {
		const found = this.findRunningBackgroundTask(chatSessionId, projectId, taskId);
		if (!found?.task.canReadOutput || !found.engine.readBackgroundOutput) return null;
		return found.engine.readBackgroundOutput(found.owner, taskId);
	}

	/**
	 * Stop one background task of a session's running stream. The engine then
	 * reports the task gone, which updates every device.
	 */
	async stopBackgroundTask(chatSessionId: string, projectId: string | undefined, taskId: string): Promise<boolean> {
		const found = this.findRunningBackgroundTask(chatSessionId, projectId, taskId);
		if (!found?.task.canStop || !found.engine.stopBackgroundTask) return false;
		debug.log('chat', `Stopping background task ${taskId} of session ${chatSessionId}`);
		return found.engine.stopBackgroundTask(found.owner, taskId);
	}

	/**
	 * Move a command or agent a session's turn waits on to the background. The
	 * engine then answers the call and lists the work, which updates every device.
	 */
	async moveToBackground(chatSessionId: string, projectId: string | undefined, taskId: string): Promise<boolean> {
		const streamState = this.getSessionStream(chatSessionId, projectId);
		if (streamState?.status !== 'active' || !streamState.abortController) return false;
		const task = [...streamState.runningTools?.values() ?? []].find((t) => t.id === taskId);
		const engine = streamState.engineInstance;
		if (!task?.toolUseId || !engine?.moveToBackground) return false;
		debug.log('chat', `Moving ${task.toolUseId} of session ${chatSessionId} to the background`);
		return engine.moveToBackground(streamState.abortController, task.toolUseId);
	}

	/**
	 * Resolve a pending AskUserQuestion for an active stream.
	 * Unblocks the engine's canUseTool callback so the SDK can continue.
	 */
	resolveUserAnswer(chatSessionId: string, projectId: string | undefined, toolUseId: string, answers: Record<string, string>): boolean {
		// Find the active stream for this session
		const sessionKey = this.getSessionKey(projectId, chatSessionId);
		const streamId = this.sessionStreams.get(sessionKey);
		if (!streamId) {
			debug.warn('chat', 'resolveUserAnswer: No stream found for session');
			return false;
		}

		const streamState = this.activeStreams.get(streamId);
		if (!streamState || streamState.status !== 'active') {
			debug.warn('chat', 'resolveUserAnswer: Stream not active');
			return false;
		}

		// The stream is live, so it is holding the engine that owns the pending
		// question. Use that one — a replacement instance holds no question to
		// answer, and a fresh one would not even be the same process.
		const engine = streamState.engineInstance;

		if (!engine?.resolveUserAnswer) {
			debug.warn('chat', 'resolveUserAnswer: Engine does not support resolveUserAnswer');
			return false;
		}

		debug.log('chat', 'Resolving AskUserQuestion answer:', { toolUseId, answers });
		// Recorded first: an engine may emit the tool_result before this returns.
		streamState.submittedAnswers.set(toolUseId, answers);
		const handled = engine.resolveUserAnswer(toolUseId, answers);
		if (!handled) streamState.submittedAnswers.delete(toolUseId);
		return handled;
	}

	async cancelStream(streamId: string, reason?: string): Promise<boolean> {
		const streamState = this.activeStreams.get(streamId);
		if (!streamState || streamState.status !== 'active') {
			return false;
		}

		// Mark as cancelled FIRST to prevent further message processing
		streamState.status = 'cancelled';
		streamState.completedAt = new Date();

		// Save partial reasoning text to DB before cancelling (persists across refresh/project switch)
		if (streamState.currentReasoningText && streamState.chatSessionId) {
			try {
				const timestamp = new Date().toISOString();
				const currentHead = sessionQueries.getHead(streamState.chatSessionId);

				const reasoningMessage: ReasoningMessage = {
					type: 'reasoning',
					createdAt: timestamp,
					messageId: crypto.randomUUID(),
					sessionId: null, // Partial cancel saves are not valid resume targets
					parent: { messageId: currentHead || null, sessionId: null, toolUseId: null },
					engine: { type: streamState.engine, provider: '', model: { id: '', name: '' }, account: { id: 0, name: '' } },
					text: streamState.currentReasoningText,
				};

				const savedMessage = messageQueries.create({
					session_id: streamState.chatSessionId,
					message: reasoningMessage,
					timestamp,
					parent_message_id: currentHead || undefined
				});

				sessionQueries.updateHead(streamState.chatSessionId, savedMessage.id);
				sessionQueries.updateOnMessage(streamState.chatSessionId, {
					messageType: 'reasoning', timestamp,
				});
				debug.log('chat', 'Saved partial reasoning on cancel:', savedMessage.id);
			} catch (error) {
				debug.error('chat', 'Failed to save partial reasoning on cancel:', error);
			}
		}

		// Save partial text to DB before cancelling (persists across refresh/project switch)
		if (streamState.currentPartialText && streamState.chatSessionId) {
			try {
				const timestamp = new Date().toISOString();
				const currentHead = sessionQueries.getHead(streamState.chatSessionId);

				const partialMessage: AssistantMessage = {
					type: 'assistant',
					createdAt: timestamp,
					messageId: crypto.randomUUID(),
					sessionId: null, // Partial cancel saves are not valid resume targets
					parent: { messageId: currentHead || null, sessionId: null, toolUseId: null },
					engine: { type: streamState.engine, provider: '', model: { id: '', name: '' }, account: { id: 0, name: '' } },
					content: [{ type: 'text', text: streamState.currentPartialText }],
					stopReason: 'interrupted',
					usage: null,
				};

				const savedMessage = messageQueries.create({
					session_id: streamState.chatSessionId,
					message: partialMessage,
					timestamp,
					parent_message_id: currentHead || undefined
				});

				sessionQueries.updateHead(streamState.chatSessionId, savedMessage.id);
				const clean = streamState.currentPartialText.replace(/```[\s\S]*?```/g, '').trim();
				sessionQueries.updateOnMessage(streamState.chatSessionId, {
					messageType: 'assistant', timestamp,
					headSummary: clean ? clean.slice(0, 200) + (clean.length > 200 ? '...' : '') : undefined,
				});
				debug.log('chat', 'Saved partial text on cancel:', savedMessage.id);
			} catch (error) {
				debug.error('chat', 'Failed to save partial text on cancel:', error);
			}
		}

		// Claude Code only: restore head_session_id to pre-stream value.
		// Claude Code SDK only returns session_id inside yielded messages, so a cancelled
		// stream's fork session_id is not a valid resume target. OpenCode creates sessions
		// synchronously, so its head_session_id is always valid — no restoration needed.
		if (streamState.engine === 'claude-code' && streamState.chatSessionId && streamState.preStreamSessionId !== undefined) {
			try {
				if (streamState.preStreamSessionId) {
					sessionQueries.updateSessionId(streamState.chatSessionId, streamState.preStreamSessionId);
				} else {
					sessionQueries.clearSessionId(streamState.chatSessionId);
				}
				debug.log('chat', `Restored head_session_id to: ${streamState.preStreamSessionId || 'null'}`);
			} catch (error) {
				debug.error('chat', 'Failed to restore head_session_id:', error);
			}
		}

		// Abort first, then release the browser locks, and only then ask the
		// engine to stop.
		//
		// The order matters and used to be the other way round. `engine.cancel()`
		// is awaited for up to five seconds, and a browser-automation batch that
		// was mid-flight kept resolving its target tab throughout — re-acquiring
		// control of a tab moments after (or before) it was handed back, under a
		// chat session whose release had already run. That is the interrupt that
		// left the tab locked with nobody to unlock it. Aborting up front makes
		// the batch stop between actions, and releasing before the wait means
		// anything that slips through is refused rather than orphaned.
		if (!streamState.abortController?.signal.aborted) {
			streamState.abortController?.abort();
		}

		// Auto-release all MCP-controlled tabs for this chat session
		if (streamState.chatSessionId) {
			browserMcpControl.releaseSession(streamState.chatSessionId);
			debug.log('mcp', `✅ Auto-released MCP tabs for session ${streamState.chatSessionId.slice(0, 8)} on stream cancellation`);
		}

		// Stop this stream's run on the engine, with a bounded timeout.
		// engine.cancel() stops the SDK work (Claude Code: close() kills subprocess,
		// OpenCode: aborts controller + HTTP abort to server). If cancel() hangs
		// (e.g. unresponsive SDK), the timeout ensures we always proceed to emit
		// events and update presence — preventing infinite loader on the frontend.
		//
		// The abortController identifies WHICH run to stop. One engine instance is
		// shared by every chat session of a project, so an untargeted cancel stops
		// whichever run the instance happened to have on hand — cancelling one chat
		// would kill another chat of the same project mid-answer.
		try {
			const engine = streamState.engineInstance;
			if (engine && streamState.abortController) {
				await Promise.race([
					engine.cancel(streamState.abortController),
					new Promise<void>(resolve => setTimeout(resolve, 5000))
				]);
			}
		} catch (error) {
			debug.error('chat', 'Error cancelling engine (non-fatal):', error);
		}

		this.emitStreamEvent(streamState, 'cancelled', {
			processId: streamState.processId,
			timestamp: streamState.completedAt.toISOString()
		});

		this.emitStreamLifecycle(streamState, 'cancelled', reason);

		// Sweep again after the engine has actually stopped: a tool call still
		// in flight during the wait above may have taken a lock that its own
		// release path will never reach.
		browserMcpControl.releaseOrphans();

		return true;
	}

	/**
	 * Clean up a stream
	 */
	private cleanupStream(streamId: string): void {
		const streamState = this.activeStreams.get(streamId);
		if (streamState) {
			const sessionKey = this.getSessionKey(streamState.projectId, streamState.chatSessionId);
			// Only delete session key if it still points to THIS stream.
			// A newer stream for the same session may have overridden the key;
			// blindly deleting it would orphan the active stream — making it
			// unfindable by getSessionStream() and breaking cancel/reconnect.
			if (this.sessionStreams.get(sessionKey) === streamId) {
				this.sessionStreams.delete(sessionKey);
			}
			if (this.sessionStreams.get(streamState.chatSessionId) === streamId) {
				this.sessionStreams.delete(streamState.chatSessionId);
			}
			this.activeStreams.delete(streamId);

			// Cleanup project context service
			projectContextService.unregisterStream(streamId);

			// Remove all listeners for this stream
			this.removeAllListeners(`stream:${streamId}`);
			this.removeAllListeners(`session:${sessionKey}`);
		}
	}

	/**
	 * Get all active streams
	 */
	getActiveStreams(): StreamState[] {
		return Array.from(this.activeStreams.values())
			.filter(stream => stream.status === 'active');
	}

	/**
	 * Save message to database and update session metadata.
	 */
	private async saveMessage(
		message: UnifiedMessage,
		sessionId: string,
		timestamp: string,
		preferredId?: string
	): Promise<DatabaseMessage | null> {
		try {
			const currentHead = sessionQueries.getHead(sessionId);

			const savedMessage = messageQueries.create({
				session_id: sessionId,
				message: message,
				timestamp,
				parent_message_id: currentHead || undefined,
				preferred_id: preferredId
			});

			sessionQueries.updateHead(sessionId, savedMessage.id);

			// ── Update session metadata ──
			try {
				const text = extractMessageText(message);
				const updateOpts: Parameters<typeof sessionQueries.updateOnMessage>[1] = {
					messageType: message.type,
					timestamp,
				};

				if (message.type === 'user' && text.trim()) {
					updateOpts.headTitle = automaticSessionTitle(text);
					// Auto-set title if this is the first user message
					if (!currentHead) {
						updateOpts.isFirstUserMessage = true;
						updateOpts.title = updateOpts.headTitle;
					}
				} else if (message.type === 'assistant' && text.trim()) {
					const clean = text.replace(/```[\s\S]*?```/g, '').trim();
					if (clean) {
						updateOpts.headSummary = clean.slice(0, 200) + (clean.length > 200 ? '...' : '');
					}
				}

				sessionQueries.updateOnMessage(sessionId, updateOpts);
			} catch (err) {
				debug.error('chat', 'Failed to update session metadata:', err);
			}

			// Update checkpoint_tree_state when saving a new checkpoint (real user message)
			if (message.type === 'user') {
				try {
					const { isCheckpointMessage, buildCheckpointTree, getCheckpointPathToRoot } = await import('../snapshot/helpers');
					const { checkpointQueries } = await import('../database/queries');

					// Check if this new message is a checkpoint
					if (isCheckpointMessage(savedMessage)) {
						const allMessages = messageQueries.getAllBySessionId(sessionId);
						const { parentMap } = buildCheckpointTree(allMessages);

						// Update active children along path from root to this new checkpoint
						const checkpointPath = getCheckpointPathToRoot(savedMessage.id, parentMap);
						if (checkpointPath.length > 1) {
							checkpointQueries.updateActiveChildrenAlongPath(sessionId, checkpointPath);
						}

						debug.log('snapshot', `Checkpoint tree state updated for new checkpoint ${savedMessage.id.slice(0, 8)}`);
					}
				} catch (err) {
					debug.error('snapshot', 'Failed to update checkpoint tree state:', err);
				}
			}

			return savedMessage;
		} catch (error) {
			debug.error('chat', 'Failed to save message to database:', error);
			return null;
		}
	}

	/**
	 * Backfill stopReason from a result event to the last assistant message in DB.
	 * Claude Code SDK may yield assistant messages with stop_reason: null during streaming;
	 * the actual stop_reason only arrives in the result event after the turn completes.
	 * Returns the mapped StopReason if backfill succeeded, null otherwise.
	 */
	private backfillStopReason(chatSessionId: string, rawStopReason: string): StopReason | null {
		try {
			const mapped: StopReason = (['end_turn', 'tool_use', 'max_tokens', 'interrupted'] as StopReason[])
				.find(r => r === rawStopReason) || 'end_turn';

			const currentHead = sessionQueries.getHead(chatSessionId);
			if (!currentHead) return null;

			const headRow = messageQueries.getById(currentHead);
			if (!headRow) return null;

			const headMsg = JSON.parse(headRow.data) as UnifiedMessage;
			if (headMsg.type !== 'assistant' || headMsg.stopReason) return null;

			const updated = { ...headMsg, stopReason: mapped };
			const { getDatabase } = require('../database');
			getDatabase().prepare('UPDATE messages SET data = ? WHERE id = ?')
				.run(JSON.stringify(updated), headRow.id);

			return mapped;
		} catch (err) {
			debug.error('chat', 'Failed to backfill stopReason:', err);
			return null;
		}
	}

	/**
	 * Hand a turn's spend to the usage ledger, then point the stream at the
	 * session this result belongs to so the next turn in it is measured from
	 * here.
	 */
	private recordTurnUsage(streamState: StreamState, result: SuccessResultEvent | ErrorResultEvent): void {
		const usage = streamState.usage;
		if (!usage) return;
		if (result.billing) {
			usageService.recordTurn({
				engine: streamState.engine,
				provider: usage.provider,
				accountId: streamState.accountId ?? null,
				accountName: usage.accountName,
				projectId: streamState.projectId ?? null,
				chatSessionId: streamState.chatSessionId || null,
				billing: result.billing,
				sessionKey: result.sessionId || null,
				resumedFrom: usage.resumedFrom,
				resumedFromPoint: usage.resumedFromPoint,
			});
		} else {
			// Nothing to record, but the turn may still have moved the account's limits.
			usageService.noteTurnEnded(streamState.engine, streamState.accountId);
		}
		if (result.sessionId) {
			usage.resumedFrom = result.sessionId;
			usage.resumedFromPoint = false;
		}
	}

	/**
	 * Backfill `usage` onto every saved assistant row for a stream.
	 *
	 * Codex SDK emits its `Usage` aggregate exactly once per turn (in
	 * `turn.completed`), well after the individual assistant items have
	 * streamed and been persisted live with `usage: null`. Without this
	 * backfill the persisted tool_use rows would carry no usage data, and
	 * after a browser refresh the frontend would lose the per-message usage
	 * that the live stream had attached in memory.
	 *
	 * Engine-gated to Codex by the caller: Claude Code and Copilot already
	 * attach per-call usage on each assistant message, so applying a
	 * stream-wide aggregate to them would overwrite that finer-grained data.
	 */
	private backfillUsageForStream(
		streamState: StreamState,
		usage: TokenUsage,
	): void {
		try {
			const { getDatabase } = require('../database');
			const db = getDatabase();
			// Only the usage is written, into the row as it was saved. The message
			// held here is the engine's own copy: storing that replaced the row's id
			// with the engine's, and the chat could no longer page back past it.
			const updateStmt = db.prepare(`UPDATE messages SET data = json_set(data, '$.usage', json(?)) WHERE id = ?`);

			// The turn's own messages: those after its prompt. A stream that took a
			// message in mid-turn holds earlier turns too, which this total is not
			// about.
			const entries = streamState.messages as any[];
			let turnStart = 0;
			for (let i = entries.length - 1; i >= 0; i--) {
				const msg = entries[i]?.message as UnifiedMessage | undefined;
				if (msg?.type === 'user' && !msg.content.some(block => block.type === 'tool_result')) {
					turnStart = i + 1;
					break;
				}
			}
			for (const entry of entries.slice(turnStart)) {
				const msg = entry?.message as UnifiedMessage | undefined;
				if (!msg || msg.type !== 'assistant') continue;
				if (msg.usage) continue;
				if (!entry.message_id) continue;

				const patched: AssistantMessage = { ...(msg as AssistantMessage), usage };
				try {
					updateStmt.run(JSON.stringify(usage), entry.message_id);
				} catch (err) {
					debug.error('chat', 'Failed to UPDATE usage row:', err);
					continue;
				}

				entry.message = patched;
				entry.usage = usage;

				this.emitStreamEvent(streamState, 'message', {
					processId: streamState.processId,
					message: patched,
					usage,
					timestamp: patched.createdAt,
					message_id: entry.message_id,
					parent_message_id: entry.parent_message_id ?? null,
				});
			}
		} catch (err) {
			debug.error('chat', 'Failed to backfill usage for stream:', err);
		}
	}

	/**
	 * Extract detailed error info from an error object.
	 * Handles engine-specific error shapes (Anthropic APIError, OpenCode SDK errors).
	 */
	private extractErrorDetail(error: unknown): string {
		if (!error) return 'Unknown error';
		// An engine adapter that fails to load because an update landed under
		// this server: say so instead of Bun's "Cannot find module" text.
		const skew = moduleSkewMessage(error);
		if (skew) return skew;
		if (typeof error === 'string') return this.normalizeErrorText(error);
		if (!(error instanceof Error)) return this.normalizeErrorText(String(error));

		const err = error as Record<string, any>;
		let message = err.message || 'Unknown error';

		// Enrich with status code if available (Anthropic APIError has .status)
		if (err.status && !message.includes(String(err.status))) {
			message += ` (status ${err.status})`;
		}

		// Enrich with nested error body (Anthropic APIError has .error.message)
		if (err.error?.message && !message.includes(err.error.message)) {
			message += ` - ${err.error.message}`;
		}

		return this.normalizeErrorText(message);
	}

	/**
	 * Strip redundant error class name prefixes from error text.
	 *
	 * Error text often passes through multiple wrapping layers (SDK → adapter → stream-manager),
	 * each potentially adding class names and "Error:" prefixes. This strips them:
	 *
	 *  "APIError: Bad Request: ..."                → "Bad Request: ..."
	 *  "UnknownError: Error: Unable to connect..." → "Unable to connect..."
	 *  "Claude Code process exited with code 1"    → unchanged
	 */
	private normalizeErrorText(text: string): string {
		let cleaned = text;

		// Strip error class name prefixes (e.g. "APIError: ", "UnknownError: ", "BadRequestError: ")
		cleaned = cleaned.replace(/^[A-Za-z]*Error:\s*/, '');

		// Strip a second redundant "Error: " that may remain (e.g. "UnknownError: Error: ...")
		cleaned = cleaned.replace(/^Error:\s*/, '');

		// A raw provider body ("Forbidden: {"errors":[…]} (status 403)") reads as its message.
		cleaned = readableProviderError(cleaned);

		return cleaned.trim() || text;
	}

	/**
	 * Check if file exists
	 */
	private async existsSync(filePath: string): Promise<boolean> {
		try {
			const file = Bun.file(filePath);
			await file.stat();
			return true;
		} catch {
			return false;
		}
	}

	/**
	 * Get all streams for a specific project
	 */
	getProjectStreams(projectId: string): StreamState[] {
		const projectStreams: StreamState[] = [];
		this.activeStreams.forEach(stream => {
			if (stream.projectId === projectId) {
				projectStreams.push(stream);
			}
		});
		return projectStreams;
	}

	/**
	 * Get all streams
	 */
	getAllStreams(): StreamState[] {
		return Array.from(this.activeStreams.values());
	}

	/**
	 * Check if project has active streams
	 */
	hasActiveStreams(projectId: string): boolean {
		for (const stream of this.activeStreams.values()) {
			if (stream.projectId === projectId && stream.status === 'active') {
				return true;
			}
		}
		return false;
	}

	/**
	 * Clean up completed streams for a project
	 */
	cleanupProjectStreams(projectId: string): void {
		const streamsToClean: string[] = [];

		this.activeStreams.forEach((stream, streamId) => {
			if (stream.projectId === projectId &&
					(stream.status === 'completed' || stream.status === 'error' || stream.status === 'cancelled')) {
				streamsToClean.push(streamId);
			}
		});

		streamsToClean.forEach(streamId => {
			this.cleanupStream(streamId);
		});
	}

	/**
	 * Cancel and clean up all streams for a specific chat session.
	 * Used when a session is deleted to remove green/amber status indicators.
	 */
	async cleanupSessionStreams(chatSessionId: string): Promise<void> {
		// Session-scoped state held elsewhere (e.g. the composer's drafts and
		// message queue) is released through this event.
		this.emit('session:cleanup', chatSessionId);

		const streamsToCancel: string[] = [];
		const streamsToClean: string[] = [];

		this.activeStreams.forEach((stream, streamId) => {
			if (stream.chatSessionId === chatSessionId) {
				if (stream.status === 'active') {
					streamsToCancel.push(streamId);
				} else {
					streamsToClean.push(streamId);
				}
			}
		});

		// Cancel active streams and await their processStream promise so the
		// finally block (snapshot capture) completes before the caller deletes
		// the session — preventing FOREIGN KEY constraint failures.
		for (const streamId of streamsToCancel) {
			await this.cancelStream(streamId, 'session-deleted');
			const stream = this.activeStreams.get(streamId);
			if (stream?.streamPromise) {
				await stream.streamPromise.catch(() => {});
			}
		}

		// Clean up non-active streams
		for (const streamId of streamsToClean) {
			this.cleanupStream(streamId);
		}
	}

	/**
	 * Clean up all completed streams
	 */
	cleanupAllCompletedStreams(): void {
		const streamsToClean: string[] = [];

		this.activeStreams.forEach((stream, streamId) => {
			if (stream.status !== 'active') {
				streamsToClean.push(streamId);
			}
		});

		streamsToClean.forEach(streamId => {
			this.cleanupStream(streamId);
		});
	}
}

// Export singleton instance
export const streamManager = new StreamManager();
