/**
 * Claude Code Engine Adapter
 *
 * Wraps the @anthropic-ai/claude-agent-sdk into the AIEngine interface.
 * SDK messages are converted to EngineOutput by ./message-converter.ts.
 *
 * query() is the only session entry point. The alternative this comment used to
 * weigh — the @alpha v2 API (unstable_v2_createSession / unstable_v2_prompt) —
 * was removed upstream in 0.3.142, before the version Clopen pins, so there is
 * no migration pending. prewarm() (@alpha since 0.3.284) parks a spare process to
 * take start-up cost off the first message, but everything Clopen varies per
 * stream is frozen at prewarm time — mcpServers (whose tool handlers are bound
 * to the project), hooks, canUseTool, env (git identity) — so a spare is only
 * reusable within one (project × profile × account × identity) and holds
 * 230-260 MB while parked. Not adopted; see docs/lessons-learned.md §10.25.
 */

import { loadEngineSdk } from '$backend/engine/sdk-loader';
import type {
	Options,
	Query,
	PermissionMode,
	PermissionResult,
	EffortLevel,
	HookInput,
	HookJSONOutput,
} from '@anthropic-ai/claude-agent-sdk';
import type { EngineOutput, BackgroundTaskOutput } from '$shared/types/unified';
import type { StructuredGenerationOptions } from '../../types';
import { ClaudeInputGate, type InputGateMessage } from './input-gate';
import { createSdkMessageConverter, toSdkUserMessage } from './message-converter';
import { WorkflowTranscriptTailer } from './workflow-transcript';
import { resolveOsPath } from '$backend/utils/paths';
import { setupEnvironmentOnce, getEngineEnv } from './environment';
import { ensureFreshClaudeAccount } from './oauth';
import { handleStreamError } from './error-handler';
import { emptyGenerationError } from '../../structured-helpers';
import { getEnabledMcpServers, getAllowedMcpTools } from '../../../mcp';
import { syncSkills } from '$backend/skills';
import { syncEngineArtifacts } from '$backend/engine/artifact-sync';
import { resolveProjectBridge, ensureClaudeProjectPlugin, buildProjectPromptContext } from '$backend/artifacts/project';
import { artifactFilter } from '$backend/profiles';
import { resolvePermissionsFromDb, isToolAllowed, hasAnyRestriction, syncPermissions } from '$backend/permissions';
import type { AIEngine, EngineQueryOptions, SteerDelivery } from '../../types';
import { EngineRuns } from '../run-registry';
import { RunInbox } from '../steering';
import type { EngineModel } from '$shared/types/unified';
import { CLAUDE_CODE_MODELS, resolveClaudeReasoning } from './models';

import { debug } from '$shared/utils/logger';

/** Pending AskUserQuestion resolver — stored while SDK is blocked waiting for user input */
interface PendingUserAnswer {
  resolve: (result: PermissionResult) => void;
  removeAbortListener: () => void;
  input: Record<string, unknown>;
  /** The run that asked — cancelling one run must not abandon another's questions. */
  run: ClaudeRun;
}

/**
 * One stream in flight on this instance. This engine instance is shared by every
 * chat session of a project, so the SDK query has to be held per run: a single
 * field holds only the most recently started stream, and cancelling any chat
 * would then close another chat's query.
 */
interface ClaudeRun {
  /** Identity of the run — the controller the caller passed to streamQuery. */
  controller: AbortController;
  query: Query | null;
  /** Messages sent mid-turn, until they are written to the CLI. */
  inbox: RunInbox;
}

/** Merge the SDK stream with Workflow transcript polling without blocking either producer. */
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
      await new Promise<void>(resolve => { this.wake = resolve; });
    }
  }
}

/**
 * The client uuids of the prompts a frame shows the CLI has taken in: the echo
 * of one (`--replay-user-messages`), or an assistant message / stream event
 * naming the user message its turn answers (SDK `user_message_uuid(s)`).
 */
function answeredPrompts(message: unknown): string[] {
  const frame = message as { type?: string; isReplay?: boolean; uuid?: string; parent_tool_use_id?: string | null; user_message_uuid?: string; user_message_uuids?: string[] };
  if (frame.type === 'user') return frame.isReplay && frame.uuid ? [frame.uuid] : [];
  if (frame.type !== 'assistant' && frame.type !== 'stream_event') return [];
  if (frame.parent_tool_use_id) return [];
  const uuids = Array.isArray(frame.user_message_uuids) ? [...frame.user_message_uuids] : [];
  if (frame.user_message_uuid) uuids.push(frame.user_message_uuid);
  return uuids;
}

export class ClaudeCodeEngine implements AIEngine {
  readonly name = 'claude-code' as const;
  private _isInitialized = false;
  private runs = new EngineRuns<ClaudeRun>();
  private pendingUserAnswers = new Map<string, PendingUserAnswer>();

  get isInitialized(): boolean {
    return this._isInitialized;
  }

  get isActive(): boolean {
    return this.runs.isActive;
  }

  async initialize(): Promise<void> {
    if (this._isInitialized) return;

    // One-time environment setup (idempotent, concurrency-safe)
    await setupEnvironmentOnce();

    this._isInitialized = true;
    debug.log('engine', '✅ Claude Code engine initialized');
  }

  async dispose(): Promise<void> {
    // Shutdown/retirement: every run on this instance goes.
    await this.stopRuns(this.runs.all());
    this.pendingUserAnswers.clear();
    this._isInitialized = false;
  }

  async getAvailableModels(): Promise<EngineModel[]> {
    return CLAUDE_CODE_MODELS;
  }

  /**
   * Stream query, converting SDK messages → EngineOutput (unified types)
   */
  async *streamQuery(options: EngineQueryOptions): AsyncGenerator<EngineOutput, void, unknown> {
    const {
      projectPath,
      prompt,
      resume,
      resumeAt,
      maxTurns = undefined,
      modelId,
      includePartialMessages = false,
      abortController,
      accountId
    } = options;

    // Map the chosen reasoning level to Claude's knobs: `off` disables thinking
    // entirely, `auto`/unset keeps adaptive thinking (Claude decides how much),
    // and an explicit effort level pairs adaptive thinking with `effort`. The
    // level is first held to what this model offers (see models.ts).
    const reasoningEffort = resolveClaudeReasoning(modelId, options.reasoningEffort);
    const claudeEffort = new Set<string>(['low', 'medium', 'high', 'xhigh', 'max']);
    const thinkingConfig: Options['thinking'] = reasoningEffort === 'off'
      ? { type: 'disabled' }
      : { type: 'adaptive', display: 'summarized' };
    const effortOption = reasoningEffort && claudeEffort.has(reasoningEffort)
      ? { effort: reasoningEffort as EffortLevel }
      : {};

    debug.log('chat', "Claude Code - Stream Query");
    debug.log('chat', { prompt });

    const streamController = abortController || new AbortController();
    const run: ClaudeRun = { controller: streamController, query: null, inbox: new RunInbox() };
    this.runs.add(run);

    const resolvedProjectPath = resolveOsPath(projectPath);
    let inputGate: ClaudeInputGate | null = null;

    try {
      // Active Profile for this stream (resolved in stream-manager). Scopes the
      // materialized artifact set + MCP connectors to the profile's bundle.
      const profileId = options.mcpContext?.profileId;
      const mcpProfileFilter = artifactFilter(profileId, 'mcp') ?? undefined;

      // Link this session's skills into Claude's isolated skills dir, where the
      // SDK picks them up via settingSources; each link leads to the folder the
      // skill lives in.
      await syncSkills('claude', profileId);
      // Commands, Subagents, and global Instructions share the same trigger.
      await syncEngineArtifacts('claude', profileId);
      // Mirror the resolved allow/deny into the isolated settings.json so the
      // rules are visible to anyone inspecting the config. Deny rules there do
      // bite even under bypassPermissions, but an allowlist has no on-disk
      // equivalent — the PreToolUse hook below is the authoritative enforcement.
      await syncPermissions('claude');

      // The repository's own artifacts Claude doesn't read natively (it reads
      // `.claude/*` and CLAUDE.md itself via settingSources). All three ride
      // per-query options, so nothing is written into the repo or into the
      // isolated config dir another session shares:
      //   - skills (e.g. `.agents/skills`) → a Clopen-owned local plugin;
      //   - subagents (e.g. `.agents/agents`) → the SDK `agents` option;
      //   - AGENTS.md + the Clopen-only project block → the appended system prompt.
      const projectBridge = await resolveProjectBridge('claude', resolvedProjectPath, options.mcpContext?.projectId);
      const projectPlugin = await ensureClaudeProjectPlugin(projectBridge);
      const projectInstructions = buildProjectPromptContext(projectBridge, { instructions: true });
      const projectAgents = projectBridge.subagents.length > 0
        ? Object.fromEntries(projectBridge.subagents.map(sub => [sub.slug, {
          description: sub.description || sub.name,
          prompt: sub.prompt,
          ...(sub.tools && { tools: sub.tools }),
          ...(sub.model && { model: sub.model })
        }]))
        : undefined;

      // Resolve the effective permission policy once per stream. Enforcement
      // lives in the PreToolUse hook, NOT in canUseTool: under
      // permissionMode 'bypassPermissions' the CLI auto-approves a tool call
      // before the permission callback is consulted (the SDK says so itself via
      // the CLAUDE_SDK_CAN_USE_TOOL_SHADOWED warning), so a callback-side check
      // would be a no-op. A PreToolUse hook sees every call regardless of mode.
      const permissions = resolvePermissionsFromDb('claude-code', options.mcpContext?.projectId, profileId);
      // Registering the hook costs one control round-trip per tool call, so only
      // pay it when there is actually a rule to enforce.
      const enforcePermissions = hasAnyRestriction(permissions);

      // Get custom MCP servers and allowed tools
      // Pass mcpContext so tool handlers are bound to the correct project
      const mcpServers = await getEnabledMcpServers(options.mcpContext, mcpProfileFilter);
      const allowedMcpTools = getAllowedMcpTools();

      debug.log('mcp', '📦 Loading custom MCP servers...');
      debug.log('mcp', `Enabled servers: ${Object.keys(mcpServers).length}`);
      debug.log('mcp', `Allowed tools: ${allowedMcpTools.length}`);

      // AskUserQuestion safety net. The CLI still routes that tool through
      // canUseTool even under bypassPermissions, but the SDK explicitly
      // documents the callback as shadowed in that mode — so we rely on
      // behaviour upstream has not promised. If a future SDK stops routing it,
      // the question would never reach the user and the failure would be
      // silent; comparing what the model asked against what the callback parked
      // turns that into a log line instead of a frozen chat.
      const questionsAsked = new Set<string>();
      const questionsParked = new Set<string>();
      const observeAskUserQuestion = (sdkMessage: unknown): void => {
        const message = sdkMessage as { type?: string; message?: { content?: unknown } };
        if (message.type !== 'assistant' || !Array.isArray(message.message?.content)) return;
        for (const block of message.message.content as Array<{ type?: string; name?: string; id?: string }>) {
          if (block.type === 'tool_use' && block.name === 'AskUserQuestion' && block.id) {
            questionsAsked.add(block.id);
          }
        }
      };

      // SDK uses cwd from options — no process.chdir() needed.
      // Environment is passed via env option — no process.env mutation.
      // When accountId is specified, the env overrides the OAuth token
      // with that specific account's token instead of the globally active one.
      // An OAuth sign-in's token lasts hours, not days: renew it before the
      // CLI starts, since the CLI takes it from the env and cannot renew it.
      await ensureFreshClaudeAccount(accountId);
      const sdkOptions: Options = {
        permissionMode: 'bypassPermissions' as PermissionMode,
        allowDangerouslySkipPermissions: true,
        cwd: resolvedProjectPath,
        env: getEngineEnv(accountId, options.gitIdentityEnv),
        systemPrompt: projectInstructions
          ? { type: "preset", preset: "claude_code", append: projectInstructions }
          : { type: "preset", preset: "claude_code" },
        settingSources: ["user", "project", "local"],
        // The plugin carries skills only; its MCP discovery is off because
        // project MCP servers come through Clopen's trust-gated bridge.
        ...(projectPlugin && { plugins: [{ type: 'local' as const, path: projectPlugin, skipMcpDiscovery: true }] }),
        ...(projectAgents && { agents: projectAgents }),
        forkSession: true,
        // Reasoning level → thinking/effort (see thinkingConfig above). Adaptive
        // thinking with summarized display keeps Opus 4.6+ emitting visible
        // thinking_delta events; 'off' disables it, an explicit level adds effort.
        thinking: thinkingConfig,
        ...effortOption,
        // Tool gating that must survive every permission mode lives in the
        // PreToolUse hook below. This callback is kept for one job only: park
        // the SDK on AskUserQuestion until the user answers. It waits without a
        // deadline on purpose — a hook would be bounded by its `timeout`
        // (default 600000 ms, and values above 2^31-1 ms overflow setTimeout and
        // fire immediately), while a parked promise simply waits until the user
        // answers or the stream is cancelled.
        canUseTool: async (_toolName, input, canUseToolOptions) => {
          if (_toolName === 'AskUserQuestion') {
            debug.log('engine', `AskUserQuestion detected (toolUseID: ${canUseToolOptions.toolUseID}), waiting for user input...`);
            questionsParked.add(canUseToolOptions.toolUseID);
            return new Promise<PermissionResult>((resolve) => {
              // Handle abort (stream cancelled while waiting)
              if (canUseToolOptions.signal.aborted) {
                resolve({ behavior: 'deny', message: 'Cancelled' });
                return;
              }
              const onAbort = () => {
                this.pendingUserAnswers.delete(canUseToolOptions.toolUseID);
                resolve({ behavior: 'deny', message: 'Cancelled' });
              };
              canUseToolOptions.signal.addEventListener('abort', onAbort, { once: true });

              this.pendingUserAnswers.set(canUseToolOptions.toolUseID, {
                run,
                resolve: (result: PermissionResult) => {
                  canUseToolOptions.signal.removeEventListener('abort', onAbort);
                  resolve(result);
                },
                removeAbortListener: () => {
                  canUseToolOptions.signal.removeEventListener('abort', onAbort);
                },
                input
              });
            });
          }
          return { behavior: 'allow' as const, updatedInput: input };
        },
        // Enforce the resolved permission policy: deny blocks the tool, an
        // allowlist (when set) blocks anything not on it. Returning an empty
        // result leaves the decision alone, so unrestricted tools fall through
        // to the mode's own auto-approve without an extra round-trip.
        ...(enforcePermissions && {
          hooks: {
            PreToolUse: [{
              hooks: [async (hookInput: HookInput): Promise<HookJSONOutput> => {
                if (hookInput.hook_event_name !== 'PreToolUse') return {};
                // AskUserQuestion is Clopen's own interaction channel, not a
                // capability the policy is about — it was exempt while the check
                // lived in canUseTool (that branch returned first), so an
                // allowlist must not start silencing questions now.
                if (hookInput.tool_name === 'AskUserQuestion') return {};
                if (isToolAllowed(permissions, hookInput.tool_name)) return {};
                debug.log('permissions', `⛔ Blocked tool "${hookInput.tool_name}" (Clopen permission policy)`);
                return {
                  hookSpecificOutput: {
                    hookEventName: 'PreToolUse',
                    permissionDecision: 'deny',
                    permissionDecisionReason: `Blocked by Clopen permission policy: ${hookInput.tool_name}`
                  }
                };
              }]
            }]
          }
        }),
        ...(modelId && { model: modelId }),
        ...(resume && { resume }),
        // A deduplicated fork: `resume` holds this conversation and more, so it
        // is cut where the original ended. forkSession stays on, so the cut is a
        // new session and the shared transcript is never rewritten.
        ...(resume && resumeAt && { resumeSessionAt: resumeAt }),
        ...(maxTurns && { maxTurns }),
        ...(includePartialMessages && { includePartialMessages }),
        forwardSubagentText: true,
        abortController: streamController,
        // The CLI echoes a prompt written to it when it takes it into the
        // conversation — for one written mid-turn, right after the tool results
        // it was waiting on (measured on 0.3.296). That echo is what accepts a
        // message sent mid-turn (see steer).
        extraArgs: { 'replay-user-messages': null },
        ...(Object.keys(mcpServers).length > 0 && { mcpServers }),
        ...(allowedMcpTools.length > 0 && { allowedTools: allowedMcpTools }),
        // Inline `settings`/`sandbox` go over stdin, not the command line. The
        // SDK is moving its default here; pinning it now keeps a future bump or
        // a first inline setting from changing how the CLI starts.
        settingsDelivery: 'initialize'
      };

      // Convert UserMessage → SDKUserMessage for SDK
      const sdkPrompt = toSdkUserMessage(prompt);
      // The prompt stays open until the CLI has nothing left to do — see
      // ClaudeInputGate. Ending it after the one message let the SDK close
      // stdin at the first result, and every tool call, permission check and
      // hook of a turn started by finished background work then failed.
      //
      // While open it also carries what the user sends mid-turn (see steer):
      // the CLI folds a prompt written during a turn into the turn at its
      // next model request, and starts a turn with one written between turns.
      // Its echo (`isReplay`, matched by uuid) comes when it does — not at the
      // write, which the CLI only queues. A frame stamped with its uuid
      // (`user_message_uuid(s)`) counts too, should the echo not come first.
      const inbox = run.inbox;
      const awaitingAnswer = new Map<string, SteerDelivery>(); // uuid → delivery, written and not yet answered
      let inputReleased = false;
      let wakeInput: (() => void) | null = null;
      const wake = () => { const resume = wakeInput; wakeInput = null; resume?.(); };
      const stopWaking = inbox.onOffer(wake);
      inputGate = new ClaudeInputGate(() => {
        inputReleased = true;
        inbox.close();
        wake();
      }, () => inbox.hasPending || awaitingAnswer.size > 0);
      const gate = inputGate;
      streamController.signal.addEventListener('abort', () => gate.shut(), { once: true });
      const promptIterable = (async function* () {
        yield sdkPrompt;
        while (true) {
          for (const delivery of inbox.take()) {
            awaitingAnswer.set(delivery.id, delivery);
            yield { ...toSdkUserMessage(delivery.prompt), uuid: delivery.id, session_id: '' } as typeof sdkPrompt;
          }
          if (inputReleased) return;
          await new Promise<void>((resolve) => { wakeInput = resolve; });
        }
      })();

      const { query } = await loadEngineSdk<typeof import('@anthropic-ai/claude-agent-sdk')>('claude-code', '@anthropic-ai/claude-agent-sdk');
      const queryInstance = query({
        prompt: promptIterable,
        options: sdkOptions,
      });

      run.query = queryInstance;

      // Per-query stateful converter so block-stop reasoning tracking persists
      // across the stream of SDK messages.
      const convertSdkMessage = createSdkMessageConverter();
      const workflowTranscripts = new WorkflowTranscriptTailer();
      const events = new EventQueue<EngineOutput>();
      let sdkStreamDone = false;

      const sdkProducer = (async () => {
        try {
          for await (const sdkMessage of queryInstance) {
            if (awaitingAnswer.size > 0) {
              for (const uuid of answeredPrompts(sdkMessage)) {
                if (awaitingAnswer.delete(uuid)) events.push({ type: 'prompt_accepted', deliveryId: uuid });
              }
            }
            gate.observe(sdkMessage as InputGateMessage);
            observeAskUserQuestion(sdkMessage);
            // Register Workflow launches after queueing the corresponding parent
            // and tool result, preserving their ordering ahead of child records.
            for (const output of convertSdkMessage(sdkMessage)) events.push(output);
            workflowTranscripts.observe(sdkMessage);
          }
        } finally {
          sdkStreamDone = true;
          workflowTranscripts.wake();
        }
      })();

      const transcriptProducer = (async () => {
        while (true) {
          const observedVersion = workflowTranscripts.changeVersion;
          for (const output of await workflowTranscripts.drain()) events.push(output);

          if (streamController.signal.aborted) break;
          if (sdkStreamDone && !await workflowTranscripts.hasActiveWorkflows()) break;
          await workflowTranscripts.waitForChange(observedVersion, streamController.signal);
        }
        // The terminal status event is authoritative; drain once more for writes
        // already queued by the filesystem before closing the merged stream.
        for (const output of await workflowTranscripts.drain()) events.push(output);
      })();

      const producers = Promise.all([sdkProducer, transcriptProducer]);
      void producers.then(() => events.close(), error => events.fail(error));
      try {
        yield* events.drain();
        await producers;
      } finally {
        stopWaking();
        workflowTranscripts.dispose();
        // A cancelled stream legitimately leaves questions unparked.
        if (!streamController.signal.aborted) {
          const unrouted = [...questionsAsked].filter(id => !questionsParked.has(id));
          if (unrouted.length > 0) {
            debug.error('engine', `AskUserQuestion never reached canUseTool (${unrouted.length}: ${unrouted.join(', ')}). The SDK likely stopped routing that tool through the permission callback under bypassPermissions — interactive questions are now unanswerable and must move to a PreToolUse hook.`);
          }
        }
      }

    } catch (error) {
      handleStreamError(error);
    } finally {
      // However the stream ends, the held-open prompt must end with it.
      inputGate?.shut();
      run.inbox.close();
      // Retire THIS run only — a concurrent stream of another chat session in
      // the same project is still using the instance.
      this.forgetRun(run);
    }
  }

  /**
   * Drop a finished run and the questions only it could have answered.
   */
  private forgetRun(run: ClaudeRun): void {
    this.runs.remove(run);
    for (const [toolUseId, pending] of this.pendingUserAnswers) {
      if (pending.run === run) this.pendingUserAnswers.delete(toolUseId);
    }
    run.query = null;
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
  private async stopRuns(targets: ClaudeRun[]): Promise<void> {
    for (const run of targets) {
      // Remove abort listeners from this run's pending AskUserQuestion promises
      // WITHOUT resolving them. Resolving causes the SDK to call
      // handleControlRequest → write() to send the permission result to the
      // subprocess. If close() has already killed the subprocess, this write
      // throws "Operation aborted" as an unhandled error, crashing the server.
      // By removing listeners and not resolving, the promises are safely
      // abandoned when close() terminates the process and the async generator
      // completes. Questions parked by OTHER runs stay put — their subprocess
      // is still alive and still waiting for an answer.
      for (const [, pending] of this.pendingUserAnswers) {
        if (pending.run === run) pending.removeAbortListener();
      }

      // Use close() to forcefully terminate the query process and clean up
      // all resources (docs: "Forcefully ends the query and cleans up all
      // resources"). Unlike interrupt() which can hang indefinitely when the
      // subprocess is unresponsive, close() is synchronous and guaranteed to
      // complete — making cancel deterministic.
      if (run.query && typeof run.query.close === 'function') {
        try {
          run.query.close();
        } catch {
          // Ignore close errors — process may already be dead
        }
      }

      if (!run.controller.signal.aborted) run.controller.abort();
      this.forgetRun(run);
    }
  }

  /**
   * The end of one background shell or monitor task's output — the CLI keeps
   * the last 8 KiB. `getTaskOutput` exists on the query at runtime but is not
   * in the SDK's typings yet (0.3.355), hence the narrow cast. Needs the run's
   * input still open, which the input gate guarantees while tasks run.
   */
  async readBackgroundOutput(owner: AbortController, taskId: string): Promise<BackgroundTaskOutput | null> {
    for (const run of this.runs.select(owner)) {
      const query = run.query as unknown as { getTaskOutput?: (id: string) => Promise<{ output: string; truncated: boolean }> } | null;
      if (typeof query?.getTaskOutput !== 'function') continue;
      try {
        const result = await query.getTaskOutput(taskId);
        return { output: result.output ?? '', truncated: !!result.truncated };
      } catch (error) {
        debug.warn('engine', `Claude getTaskOutput(${taskId}) failed:`, error);
        return null;
      }
    }
    return null;
  }

  /** Stop one background task; the run and its other tasks keep going. */
  async stopBackgroundTask(owner: AbortController, taskId: string): Promise<boolean> {
    for (const run of this.runs.select(owner)) {
      if (typeof run.query?.stopTask !== 'function') continue;
      try {
        await run.query.stopTask(taskId);
        return true;
      } catch (error) {
        debug.warn('engine', `Claude stopTask(${taskId}) failed:`, error);
        return false;
      }
    }
    return false;
  }

  /** Move a command or agent the turn waits on to the background (the CLI's Ctrl+B). */
  async moveToBackground(owner: AbortController, toolUseId: string): Promise<boolean> {
    for (const run of this.runs.select(owner)) {
      if (typeof run.query?.backgroundTasks !== 'function') continue;
      try {
        return await run.query.backgroundTasks(toolUseId);
      } catch (error) {
        debug.warn('engine', `Claude backgroundTasks(${toolUseId}) failed:`, error);
        return false;
      }
    }
    return false;
  }

  /**
   * Interrupt a run (soft stop). Targeted like `cancel`.
   */
  async interrupt(owner: AbortController): Promise<void> {
    const targets = this.runs.select(owner);
    for (const run of targets) {
      if (run.query && typeof run.query.interrupt === 'function') {
        await run.query.interrupt();
      }
    }
  }

  /**
   * Write what the user sent mid-turn to the run's CLI (see AIEngine.steer).
   * Refused once the run's input has closed: the CLI has nothing left to do
   * and is on its way out.
   */
  async steer(owner: AbortController, delivery: SteerDelivery): Promise<boolean> {
    const [run] = this.runs.select(owner);
    return !!run && run.inbox.offer([delivery]);
  }

  /**
   * Change permission mode for one run's query.
   */
  async setPermissionMode(mode: PermissionMode, owner: AbortController): Promise<void> {
    for (const run of this.runs.select(owner)) {
      if (run.query && typeof run.query.setPermissionMode === 'function') {
        await run.query.setPermissionMode(mode);
      }
    }
  }

  /**
   * Resolve a pending AskUserQuestion by providing the user's answers.
   * This unblocks the canUseTool callback, allowing the SDK to continue.
   */
  resolveUserAnswer(toolUseId: string, answers: Record<string, string>): boolean {
    const pending = this.pendingUserAnswers.get(toolUseId);
    if (!pending) {
      debug.warn('engine', 'resolveUserAnswer: No pending question for toolUseId:', toolUseId);
      return false;
    }

    debug.log('engine', `Resolving AskUserQuestion (toolUseID: ${toolUseId})`);

    pending.resolve({
      behavior: 'allow',
      updatedInput: {
        ...pending.input,
        answers
      }
    });

    this.pendingUserAnswers.delete(toolUseId);
    return true;
  }

  /**
   * One-shot structured JSON generation.
   * Uses query() with no tools, outputFormat, and maxTurns: 1.
   */
  async generateStructured<T = unknown>(options: StructuredGenerationOptions): Promise<T> {
    const {
      prompt,
      modelId,
      schema,
      projectPath,
      abortController,
      accountId
    } = options;

    if (!this._isInitialized) {
      await this.initialize();
    }

    const controller = abortController || new AbortController();
    const resolvedPath = resolveOsPath(projectPath);
    await ensureFreshClaudeAccount(accountId);

    // Optimized for one-shot structured generation:
    // - tools: [] prevents tool use (no agentic loops)
    // - persistSession: false skips writing session to disk
    // - effort: 'low' reduces processing overhead for simple tasks
    // - thinking disabled removes reasoning overhead
    // - minimal systemPrompt avoids loading heavy defaults
    // - no maxTurns: structured output has its own retry limit
    const sdkOptions: Options = {
      permissionMode: 'bypassPermissions' as PermissionMode,
      allowDangerouslySkipPermissions: true,
      cwd: resolvedPath,
      env: getEngineEnv(accountId),
      systemPrompt: 'You are a structured data generator. Return JSON matching the provided schema.',
      tools: [],
      outputFormat: {
        type: 'json_schema',
        schema
      },
      persistSession: false,
      effort: 'low',
      thinking: { type: 'disabled' },
      ...(modelId && { model: modelId }),
      settingsDelivery: 'initialize',
      abortController: controller
    };

    // Use plain string prompt — simpler and faster than AsyncIterable
    const { query } = await loadEngineSdk<typeof import('@anthropic-ai/claude-agent-sdk')>('claude-code', '@anthropic-ai/claude-agent-sdk');
    const queryInstance = query({
      prompt,
      options: sdkOptions
    });

    let structuredOutput: unknown = null;
    let resultText = '';
    let lastError = '';

    try {
      for await (const message of queryInstance) {
        debug.log('engine', `[structured] message type=${message.type}, subtype=${'subtype' in message ? message.subtype : 'n/a'}`);

        if (message.type === 'result') {
          if (message.subtype === 'success') {
            const result = message as any;
            structuredOutput = result.structured_output;
            resultText = result.result || '';
            debug.log('engine', `[structured] success: structured_output=${!!structuredOutput}, resultLen=${resultText.length}`);
          } else {
            const errResult = message as any;
            lastError = errResult.errors?.join('; ') || '';
            const subtype = errResult.subtype || '';

            // Map SDK error subtypes to user-friendly messages
            if (subtype === 'error_max_structured_output_retries') {
              lastError = 'Failed to generate valid structured output after multiple attempts';
            } else if (subtype === 'error_max_turns') {
              lastError = 'Generation exceeded turn limit';
            } else if (!lastError) {
              lastError = subtype || 'unknown error';
            }

            debug.error('engine', `[structured] result error: ${lastError}`);
          }
        }
      }
    } catch (error) {
      handleStreamError(error);
      // handleStreamError swallows AbortError — if we reach here without throw, it was cancelled
      throw new Error('Generation was cancelled');
    }

    if (structuredOutput) {
      return structuredOutput as T;
    }

    // Fallback: parse the text result as JSON
    if (resultText) {
      try {
        return JSON.parse(resultText) as T;
      } catch {
        debug.warn('engine', `[structured] result text is not valid JSON: ${resultText.slice(0, 200)}`);
      }
    }

    throw emptyGenerationError('Claude Code', lastError || undefined);
  }
}
