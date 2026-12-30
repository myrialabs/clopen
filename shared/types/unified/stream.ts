/**
 * Engine output and streaming event types.
 *
 * Defines all events yielded by engine adapters during query execution.
 * The stream-manager routes each event type:
 * - Messages → save to DB + emit to WebSocket
 * - Stream events → forward to frontend for live typing
 * - System/result events → extract metadata, emit notifications
 */

import type { TokenUsage } from './common';
import type { UsageEntry } from '../usage';
import type {
	UserMessage,
	AssistantMessage,
	ReasoningMessage,
	CompactBoundaryMessage,
	UnifiedMessage,
	MessageEngine,
} from './message';

// ============================================================
// Stream Events (transient, not persisted)
// ============================================================

export interface TextDeltaEvent {
	type: 'stream_event';
	event: 'delta';
	sessionId: string;
	text: string;
	reasoning: boolean;
}

export interface StreamLifecycleEvent {
	type: 'stream_event';
	event: 'start' | 'stop';
	sessionId: string;
	reasoning: boolean;
}

export type StreamEvent =
	| TextDeltaEvent
	| StreamLifecycleEvent;

// ============================================================
// Result Events (transient, completion info)
// ============================================================

/**
 * What a turn spent, per model, for the usage ledger.
 *
 * Engines report spend in two shapes and the adapter says which:
 *   - `turn`    — the entries cover this turn only (Copilot, OpenCode, Pi,
 *                 Cline, Grok Build once the adapter sums the turn's calls).
 *   - `session` — running totals for the engine session, carried across
 *                 resume and fork (Claude `modelUsage`, Codex
 *                 `turn.completed.usage`, Qwen `result.usage`). The
 *                 stream-manager subtracts the totals it recorded for the
 *                 session this turn resumed from.
 *
 * `turnOnly` is this turn alone, summed from its per-call usage. It is used
 * for a `session` report only when no earlier total is on record — a session
 * that began before usage was tracked — so its first tracked turn is not
 * charged with everything before it.
 */
export interface TurnBilling {
	scope: 'turn' | 'session';
	entries: UsageEntry[];
	turnOnly?: UsageEntry[];
}

export interface SuccessResultEvent {
	type: 'result';
	subtype: 'success';
	sessionId: string;
	numTurns: number;
	usage: TokenUsage;
	stopReason: string | null;
	billing?: TurnBilling;
}

export interface ErrorResultEvent {
	type: 'result';
	subtype: 'error_max_turns' | 'error_during_execution' | 'error_max_budget';
	sessionId: string;
	errors: string[];
	/** A turn that failed part-way still spent what it used before failing. */
	billing?: TurnBilling;
}

export type ResultEvent =
	| SuccessResultEvent
	| ErrorResultEvent;

// ============================================================
// System Events (transient)
// ============================================================

export interface SystemInitEvent {
	type: 'system_init';
	sessionId: string;
	model: string;
	engine: string;
	tools: string[];
	mcpServers: McpServerStatus[];
}

/**
 * MCP connection state as the engine reported it at session init.
 *
 * The vocabulary is the Claude Agent SDK's, which is the widest any adapter
 * feeds in; `disconnected` is Clopen's own fallback for a producer that sent no
 * status at all (Qwen types the field as a bare `string`). Two of these are not
 * failures and must not raise a toast: `needs-auth` means the server wants
 * credentials configured in Library → Integrations, and `pending` means still
 * connecting — routine since claude-agent-sdk 0.3.282 made MCP servers connect
 * in the background so a slow server no longer delays session start. See the
 * `system_init` arm of stream-manager.ts.
 */
export interface McpServerStatus {
	name: string;
	status: 'connected' | 'pending' | 'needs-auth' | 'failed' | 'disabled' | 'disconnected';
}

const MCP_SERVER_STATUSES = new Set<McpServerStatus['status']>([
	'connected', 'pending', 'needs-auth', 'failed', 'disabled', 'disconnected'
]);

/**
 * Narrow an engine-reported MCP status string into the union above.
 *
 * Every SDK that carries this field types it as a bare `string` — the Claude
 * Agent SDK included, whose own richer `McpServerStatus` belongs to a different
 * API surface than the `system:init` payload. So the value has to be checked,
 * not asserted, and the check lives here rather than beside each call site: a
 * per-adapter copy of the vocabulary is how one of them goes stale while
 * type-checking clean.
 *
 * Anything unrecognised or absent becomes `disconnected`, which reads as
 * "reported nothing usable" and raises a toast. Do not fold it into a soft
 * status to quiet the toast: a genuinely unreachable server would then be
 * indistinguishable from one that is still connecting.
 */
export function toMcpServerStatus(status: string | undefined): McpServerStatus['status'] {
	return MCP_SERVER_STATUSES.has(status as McpServerStatus['status'])
		? (status as McpServerStatus['status'])
		: 'disconnected';
}

export type RateLimitType =
	| 'five_hour'
	| 'seven_day'
	| 'seven_day_opus'
	| 'seven_day_sonnet'
	| 'overage'
	| 'seven_day_overage_included';

export interface RateLimitEvent {
	type: 'rate_limit';
	sessionId: string;
	status: 'rejected' | 'allowed_warning';
	utilization: number;
	resetsAt: number | null;
	rateLimitType: RateLimitType | null;
}

/**
 * Transient, non-persisted notification surfaced as a toast; the stream-manager
 * routes it to a `chat:notification`.
 *
 * Reserved for things the transcript alone cannot explain: a turn that produced
 * no output (Pi, Cline), an answer that came from a fallback model after a
 * refusal (Claude), a request cancelled because the account's credit limit ran
 * out (Copilot). Routine progress does NOT belong here — backgrounded task
 * outcomes already land in the transcript, and toasting them was pure noise.
 */
export interface NotificationEvent {
	type: 'notification';
	sessionId: string;
	level: 'info' | 'warning' | 'error';
	title: string;
	message: string;
}

/**
 * The background work an engine is still running for this stream — commands or
 * agents it started without waiting for them — as the COMPLETE current list
 * (empty once everything finished).
 *
 * Some engines start a turn on their own when such work finishes, after the
 * turn that started it already ended (Claude Code; OpenCode with background
 * sub-agents enabled). Others hold their completion signal until it is done
 * (Qwen Code holds `result`, Copilot holds `session.idle`). Claude Code,
 * Copilot and Qwen Code (its agents and monitors — its background shells are
 * not reported to an SDK host) emit this; Codex, Pi and Cline have no such
 * work, and Grok Build and OpenCode do not report theirs. An adapter that emits it
 * must keep its stream — and its channel back to Clopen for tools and
 * permissions — open until the list is empty and the engine is idle. Every
 * device lists the work above the composer while the stream runs.
 *
 * Tasks the engine marks as not being activity (Claude's `ambient` watchers)
 * never appear here.
 */
export interface BackgroundWorkEvent {
	type: 'background_work';
	sessionId: string;
	tasks: BackgroundTask[];
	/** How tasks that just left the list ended, when the engine says. */
	ended?: Array<{ id: string; status: BackgroundTaskEndStatus }>;
}

export type BackgroundTaskKind = 'shell' | 'agent' | 'workflow' | 'other';
/**
 * Who knows about the work: the engine reported it, the AI started it with
 * `clopen-detach` (backend/agent-processes), or it is a tool call the turn is
 * still waiting on.
 */
export type BackgroundTaskOrigin = 'engine' | 'kept' | 'foreground';
export type BackgroundTaskEndStatus = 'completed' | 'failed' | 'stopped';

/** One piece of background work, as the engine reports it. */
export interface BackgroundTask {
	id: string;
	kind: BackgroundTaskKind;
	/** Unset means 'engine'. */
	origin?: BackgroundTaskOrigin;
	/** What the work is, for people: the command's description, or the agent's. */
	title: string;
	/** The command line, for shell work. */
	command?: string;
	/** The tool call that started it, once known. */
	toolUseId?: string;
	startedAt: string;
	/** Whether its output can be read live (see AIEngine.readBackgroundOutput). */
	canReadOutput?: boolean;
	/** Whether it can be stopped on its own (see AIEngine.stopBackgroundTask). */
	canStop?: boolean;
	/** Whether a call the turn waits on can go to the background (see AIEngine.moveToBackground). */
	canMoveToBackground?: boolean;
}

/** A background task as the stream tracks it: running, or recently ended. */
export interface TrackedBackgroundTask extends BackgroundTask {
	status: 'running' | BackgroundTaskEndStatus;
	endedAt?: string;
	/**
	 * A process another chat of the project kept running (`origin: 'kept'`),
	 * listed here too: it serves the whole project, and a chat that uses it
	 * must be able to see and stop it.
	 */
	fromOtherChat?: boolean;
}

/** The latest output of one background task. */
export interface BackgroundTaskOutput {
	output: string;
	/** True when `output` is only the end of a longer output. */
	truncated: boolean;
}

/**
 * The engine is retrying a failed model request (rate limit, overload, no
 * response, dropped connection) and the turn is NOT over.
 *
 * Every SDK retries on its own, and every one of them says so in its own
 * dialect — Claude `system/api_retry`, Codex "Reconnecting… n/m", Qwen
 * `system/retry`, Copilot `model.turn_retry`, Pi `auto_retry_start`, Cline
 * `status-notice`, OpenCode `session.status: retry`. Dropping those left the
 * user looking at a spinner for minutes, so adapters translate them into this
 * one shape (build it with `engineRetryStatus` from `$shared/utils/engine-status`)
 * and the chat shows "Rate limited, retrying (attempt 3 of 10) in 17s".
 *
 * Transient: never persisted. The stream manager keeps the latest one on the
 * stream until the engine produces anything else.
 */
export interface EngineRetryStatus {
	kind: 'retrying';
	/** 1-based attempt about to run; null when the SDK doesn't count. */
	attempt: number | null;
	/** Retry budget; null when unknown. */
	maxAttempts: number | null;
	/** Epoch ms of the next attempt; null when the SDK doesn't say. */
	retryAt: number | null;
	/** Short human summary of what failed — see `describeProviderError`. */
	reason: string;
}

/**
 * Nothing at all has come from the engine for `ENGINE_SILENCE_MS` while the
 * turn is not waiting on a tool, the user, or background work. Never emitted
 * by an adapter: the stream manager derives it, so it also covers the SDKs
 * that retry or hang without saying anything (Grok Build, a provider that never
 * answers).
 */
export interface EngineSilentStatus {
	kind: 'silent';
	/** Epoch ms of the engine's last output. */
	since: number;
}

/** What the chat shows instead of the plain spinner while a turn is stuck. */
export type EngineActivityStatus = EngineRetryStatus | EngineSilentStatus;

export interface EngineStatusEvent {
	type: 'engine_status';
	sessionId: string;
	status: EngineRetryStatus;
	/**
	 * Set when the failure is one no retry can fix (the model is not on the
	 * account's plan, the provider rejected the request as malformed, the
	 * quota is used up). The stream manager ends the turn with this message
	 * instead of letting the SDK retry it — some SDKs retry anything whose
	 * body happens to contain "503" (Cloudflare's error code 5035).
	 */
	giveUp?: string | null;
}

/**
 * A message sent while the turn was running has been taken by the engine: from
 * here on the model reads it (see AIEngine.steer). The stream manager saves it
 * to the chat at this point — not when it was sent — so the conversation shows
 * it exactly where the engine took it in.
 *
 * Emitted once per delivery, in the order they were handed over, before any
 * output that answers it.
 */
export interface PromptAcceptedEvent {
	type: 'prompt_accepted';
	/** The `SteerDelivery.id` it was handed over with. */
	deliveryId: string;
}

// ============================================================
// Engine Output
// ============================================================

/**
 * Union of all events yielded by engine adapters via AsyncGenerator.
 * Stream-manager discriminates on `type` to route each event.
 */
export type EngineOutput =
	| UserMessage
	| AssistantMessage
	| ReasoningMessage
	| CompactBoundaryMessage
	| StreamEvent
	| ResultEvent
	| SystemInitEvent
	| RateLimitEvent
	| NotificationEvent
	| BackgroundWorkEvent
	| EngineStatusEvent
	| PromptAcceptedEvent;

// ============================================================
// Stream Transport (WebSocket layer)
// ============================================================

export type StreamEventType =
	| 'connection'
	| 'message'
	| 'partial'
	| 'notification'
	| 'complete'
	| 'error'
	| 'cancelled';

export type StreamStatus = 'active' | 'completed' | 'error' | 'cancelled';

export interface StreamNotification {
	type: 'info' | 'warning' | 'error';
	title: string;
	message: string;
}

/**
 * One streamed piece of an assistant (or reasoning) block.
 *
 * `update` carries only `deltaText`, placed at `offset` within the block; the
 * full text is sent once, on `end`. `block` changes on every `start`.
 */
export interface PartialMessageData {
	processId: string;
	eventType: 'start' | 'update' | 'end';
	block: number;
	/** Length of the block's text before `deltaText` (on `start` and `update`). */
	offset?: number;
	/** The block's full text — on `end` only. */
	partialText?: string;
	deltaText: string;
	reasoning: boolean;
	timestamp: string;
}

export interface MessageTransportData {
	processId: string;
	message: UnifiedMessage;
	usage?: TokenUsage;
}

export interface StreamRequest {
	projectPath: string;
	projectId: string;
	chatSessionId: string;
	prompt: UserMessage;
	engine: MessageEngine;
	/**
	 * Server-trusted id of the user who started the stream (from the WS
	 * connection). Used to route Web Push notifications to their devices when
	 * Chrome is closed.
	 * Absent for streams started before this field existed.
	 */
	requestedByUserId?: string;
	/**
	 * Reasoning/thinking level token chosen for this session (native per engine).
	 * `null`/absent → the engine's own default applies. Persisted to
	 * `chat_sessions.reasoning_effort` like engine/model.
	 */
	reasoningEffort?: string | null;
	/**
	 * Active Profile chosen for this session (bundle of Skills/Commands/Subagents/
	 * MCP/Permissions). `null` = explicit "no profile"; `undefined` = client didn't
	 * send one → the stream falls back to the project's default profile. Persisted
	 * to `chat_sessions.profile_id` like engine/model.
	 */
	profileId?: number | null;
}
