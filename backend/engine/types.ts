/**
 * Engine Types (Backend)
 *
 * Defines the AIEngine interface that all engine adapters must implement.
 * Every adapter converts SDK-specific events to EngineOutput (unified format)
 * so stream-manager and frontend remain engine-agnostic.
 */

import type { EngineType, UserMessage, EngineOutput } from '$shared/types/unified';
import type { EngineModel, BackgroundTaskOutput } from '$shared/types/unified';

export type { EngineType };

/** Execution context for MCP tool handlers (project isolation) */
export interface McpExecutionContext {
	projectId?: string;
	chatSessionId?: string;
	streamId?: string;
	/**
	 * Active Profile for this stream (resolved in stream-manager from the
	 * session's choice or the project default). Scopes the materialized artifact
	 * set + MCP connectors to the profile's bundle. Undefined = no active profile.
	 */
	profileId?: number;
}

/** Options passed to engine.streamQuery() */
export interface EngineQueryOptions {
	projectPath: string;
	prompt: UserMessage;
	resume?: string;
	/**
	 * Cut the resumed session at this entry (Claude: `resumeSessionAt`). Set when
	 * `resume` is an alias target — the transcript the user is continuing was
	 * deduplicated into a later fork that holds it, and this is where it ended.
	 * Engines that cannot cut a session never receive one.
	 */
	resumeAt?: string;
	forkSession?: boolean;
	maxTurns?: number;
	/** Provider slug (e.g. 'anthropic', 'openai'). Required for OpenCode. */
	providerSlug: string;
	/** Model ID (e.g. 'claude-opus-4-6', 'gpt-5'). */
	modelId: string;
	/**
	 * Reasoning/thinking level token chosen for this turn (native per engine —
	 * see `EngineModel.capabilities.reasoningControl`). Undefined → the engine's
	 * own default applies. Each adapter clamps/maps it to its SDK's knob.
	 */
	reasoningEffort?: string;
	includePartialMessages?: boolean;
	abortController?: AbortController;
	accountId?: number;
	/** Context bound to MCP tool handlers for project isolation */
	mcpContext?: McpExecutionContext;
	/**
	 * `GIT_CONFIG_*` block for the git identity of whoever asked for this turn
	 * (see `backend/git/identity`). Adapters merge it into the environment of
	 * the process they spawn, so a `git commit` the agent runs through its shell
	 * tool is authored by the same identity as one made from the Git panel.
	 *
	 * Resolved once per turn by the stream manager rather than by each adapter:
	 * the adapter knows how to spawn its engine, not who is driving it.
	 */
	gitIdentityEnv?: Record<string, string>;
}

/**
 * What the user sent while a run was going, handed to that run as one prompt.
 * Several messages sent close together travel as one delivery. `prompt` is the
 * ENGINE prompt — memory and environment notes already prepended, like the
 * prompt a run starts with.
 */
export interface SteerDelivery {
	id: string;
	prompt: UserMessage;
}

/** Options for one-shot structured generation (no tools, no streaming) */
export interface StructuredGenerationOptions {
	prompt: string;
	/** Provider slug (e.g. 'anthropic', 'openai'). Required for OpenCode. */
	providerSlug: string;
	/** Model ID. */
	modelId: string;
	schema: Record<string, unknown>;
	projectPath: string;
	abortController?: AbortController;
	accountId?: number;
}

/** The contract every engine adapter must fulfil */
export interface AIEngine {
	/** Engine identifier */
	readonly name: EngineType;

	/** Whether the engine has been initialized */
	readonly isInitialized: boolean;

	/** Lazy initialization (start server, load config, etc.) */
	initialize(): Promise<void>;

	/** Cleanup resources */
	dispose(): Promise<void>;

	/**
	 * Stream a query.
	 * MUST yield events in EngineOutput format (unified types).
	 */
	streamQuery(options: EngineQueryOptions): AsyncGenerator<EngineOutput, void, unknown>;

	/**
	 * Cancel ONE run — the stream whose AbortController is `owner`.
	 *
	 * One engine instance is shared by every chat session of a project, so it can
	 * be streaming several chats at once. `owner` is the controller that stream
	 * passed to `streamQuery`, and the same object `StreamState.abortController`
	 * holds — the handle both sides already agree on. Adapters must stop that run
	 * alone and leave the others streaming.
	 *
	 * The parameter is deliberately required: there is no "cancel whatever you
	 * are doing" for callers. Stopping every run is `dispose()`'s job, and only
	 * shutdown and engine retirement get to ask for it.
	 */
	cancel(owner: AbortController): Promise<void>;

	/** Interrupt one run (soft stop). Targeted like `cancel`. */
	interrupt(owner: AbortController): Promise<void>;

	/**
	 * Hand what the user sent while ONE run (targeted like `cancel`) is going to
	 * that run. Every engine behaves the same, whatever its SDK offers:
	 *
	 * - The stream manager calls this only at a step boundary — every tool
	 *   call of the turn has its result, or the turn has ended — so a running
	 *   command and an answered question are never cut short.
	 * - The model reads them at its next step: an engine that can take input
	 *   mid-turn gets them as such; one that cannot has the request it just
	 *   started (nothing written yet) stopped and goes on from its session
	 *   with them. Completed work is never lost.
	 * - The run yields `prompt_accepted` once the engine has it, before any
	 *   output that answers it.
	 *
	 * Returns false when the run no longer takes input (it has ended, or is
	 * ending): nothing was taken, and the caller starts them as a new turn.
	 */
	steer(owner: AbortController, delivery: SteerDelivery): Promise<boolean>;

	/** True while at least ONE run is in flight — not just the most recent one. */
	readonly isActive: boolean;

	/** Return the list of models this engine supports */
	getAvailableModels(): Promise<EngineModel[]>;

	/**
	 * Resolve a pending AskUserQuestion by providing the user's answers.
	 * Unblocks the canUseTool callback so the SDK can continue.
	 */
	resolveUserAnswer?(toolUseId: string, answers: Record<string, string>): boolean;

	/**
	 * The latest output of one background task of ONE run (targeted like
	 * `cancel`). Null when the task is unknown or its output cannot be read.
	 * Only offered for tasks the adapter reported with `canReadOutput`.
	 */
	readBackgroundOutput?(owner: AbortController, taskId: string): Promise<BackgroundTaskOutput | null>;

	/**
	 * Stop one background task of ONE run, leaving the run and its other tasks
	 * alone. Only offered for tasks the adapter reported with `canStop`.
	 */
	stopBackgroundTask?(owner: AbortController, taskId: string): Promise<boolean>;

	/**
	 * Move a command or agent ONE run is waiting on to the background: its tool
	 * call answers at once, the turn goes on and the work keeps running as a
	 * background task. False when that call is no longer waited on.
	 */
	moveToBackground?(owner: AbortController, toolUseId: string): Promise<boolean>;

	/**
	 * One-shot structured JSON generation (no tools, no streaming).
	 * Returns parsed JSON matching the provided schema.
	 * Optional — engines that don't support it leave undefined.
	 */
	generateStructured?<T = unknown>(options: StructuredGenerationOptions): Promise<T>;
}
