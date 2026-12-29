[← Engine adapter guide](../README.md)

## 2. The `backend/engine/` layer — core contract

### 2.1 `types.ts` — the `AIEngine` interface

```ts
export interface AIEngine {
  readonly name: EngineType;          // 'claude-code' | 'opencode' | 'copilot'
  readonly isInitialized: boolean;
  readonly isActive: boolean;

  initialize(accountId?: number): Promise<void>;  // lazy; idempotent
  dispose(): Promise<void>;           // called per-project & on shutdown
  cancel(owner: AbortController): Promise<void>;     // hard cancel, ONE run
  interrupt(owner: AbortController): Promise<void>;  // soft stop, ONE run
  steer(owner: AbortController, delivery: SteerDelivery): Promise<boolean>; // a message sent mid-turn (§2.3b)

  streamQuery(options: EngineQueryOptions):
    AsyncGenerator<EngineOutput, void, unknown>;

  getAvailableModels(): Promise<EngineModel[]>;

  // Optional
  resolveUserAnswer?(toolUseId: string, answers: Record<string,string>): boolean;
  generateStructured?<T>(options: StructuredGenerationOptions): Promise<T>;
  readBackgroundOutput?(owner: AbortController, taskId: string): Promise<BackgroundTaskOutput | null>;
  stopBackgroundTask?(owner: AbortController, taskId: string): Promise<boolean>;
  moveToBackground?(owner: AbortController, toolUseId: string): Promise<boolean>;
}
```

Four invariants:

1. **`streamQuery` is the only streaming output path.** It is an
   `AsyncGenerator<EngineOutput>`. The adapter translates SDK events into
   `EngineOutput` — that is all.
2. **Streaming state lives on the RUN, never on the instance.**
   `getProjectEngine` returns one instance per `(projectId, engineType)`, so an
   instance is isolated from other *projects* — and shared by every chat session
   *within* one project. Several of them stream at the same time. An
   `activeController` / `activeQuery` / `activeSessionId` field therefore holds
   whichever chat started last, and the earlier one silently loses its handles.
   That is not theoretical: it is how `cancel()` came to abort a different chat
   than the one the user stopped, how a finished stream made `isActive` report
   idle while another was still running (letting engine retirement dispose it
   mid-answer), and how OpenCode 1 leaked a pooled-server hold per
   overwritten stream.

   So every adapter keeps a `private runs = new EngineRuns<XxxRun>()`
   ([`adapters/run-registry.ts`](../adapters/run-registry.ts)) and puts each
   stream's controller, SDK handle, session id, server binding and parked
   questions in its own `XxxRun`. The registry keys runs by the AbortController
   the caller passed to `streamQuery` — the same object
   `StreamState.abortController` holds, so no id has to be minted or kept in
   sync. `isActive` is `this.runs.isActive` (any run, not the latest one), the
   stream's `finally` retires only its own run, and anything keyed by tool id
   (`pendingUserAnswers`, `pendingAsks`, `pendingQuestions`) records which run
   parked it so a cancel drops that run's entries alone.

   `cancel(owner)` and `interrupt(owner)` take the run to stop, and the
   parameter is required on purpose — there is no "cancel whatever you are
   doing" for callers outside the adapter. Adapters implement the teardown once
   in a private `stopRuns(targets)`, called with `this.runs.select(owner)` from
   `cancel` and with `this.runs.all()` from `dispose()`. Stopping everything is
   `dispose()`'s job; only shutdown and engine retirement get to ask for it.
3. **Init is lazy & concurrency-safe.** The first `streamQuery` /
   `getAvailableModels` call triggers `initialize()`. Multiple parallel
   callers **must** share a single init promise. See:
   - `claude/environment.ts::setupEnvironmentOnce`
   - `opencode/host.ts::ensureHost`
4. **`generateStructured` callers resolve their target first.** The
   `providerSlug` a client hands to a one-shot JSON call is a *hint*, not
   truth — every call site pipes it through
   `resolveGenerationTarget(engine, modelId, providerHint)`
   (`backend/engine/resolve-model.ts`) and uses what comes back. The engine's
   own catalog is the only source of truth for which provider (and account) a
   model belongs to. Skipping this "works" on the five engines that ignore the
   slug and fails on OpenCode, Pi, and Cline. See §10.16 point 3.

### 2.2 `index.ts` — registry & lifecycle

Adapters are reached only through `ENGINE_LOADERS`, a total
`Record<EngineType, () => Promise<AIEngine>>` of dynamic imports. Nothing in
the registry statically imports an adapter, so boot loads no engine and a
broken one cannot take the others down (§10.24). Creation is therefore
**async**, and the cache holds the in-flight promise so concurrent callers
share one instance instead of racing to build two.

| Accessor                             | Kind  | Used for                                      |
|--------------------------------------|-------|-----------------------------------------------|
| `getEngine(type)`                    | async | Global singleton — `models:list`, settings    |
| `getProjectEngine(projectId, type)`  | async | Streaming chat — one instance per project, shared by its chat sessions |
| `findProjectEngine(projectId, type)` | sync  | An engine that must already exist — cancel, answer routing |

`findProjectEngine` returns `undefined` rather than creating one: cancelling a
stream or routing an `AskUserQuestion` answer acts on a stream that is already
running, and a fresh instance would have nothing to cancel and no pending
question. Reach for it whenever "not there" is a real answer.

A load failure is **not** caught here. It reaches the user through the single
readiness surface (`checkEngineSetup` → chat error carrying an **Open Install**
button); a second handler would let a broken engine look like a working one.

Cleanup:
- `disposeProjectEngines(projectId)` when a project closes.
- `disposeAllEngines()` at server shutdown — also calls
  `disposeOpenCodeHost()`. Pattern: when an adapter owns a process-wide
  resource (a subprocess, an in-process host), expose `disposeXxx()` from the
  adapter's **helper module** (`adapters/<name>/host.ts`) and import it from
  there in `index.ts` —
  importing it through the adapter barrel would pull the engine class into the
  boot graph and undo the lazy loading.

### 2.3 `EngineOutput` — the event contract

In `shared/types/unified/stream.ts`:

```ts
type EngineOutput =
  | UserMessage          // persisted to DB
  | AssistantMessage     // persisted to DB
  | ReasoningMessage     // persisted to DB
  | CompactBoundaryMessage
  | StreamEvent          // transient: 'start' | 'stop' | 'delta'
  | ResultEvent          // transient: success / error_max_turns / etc.
  | SystemInitEvent      // transient: model + tools + mcpServers
  | RateLimitEvent       // transient
  | NotificationEvent    // transient: toast for what the transcript can't explain
  | BackgroundWorkEvent  // transient: background work still running
  | EngineStatusEvent    // transient: the engine is retrying a failed request (§2.3a)
  | PromptAcceptedEvent; // a message sent mid-turn was taken in (§2.3b)
```

`stream-manager.ts` discriminates on `output.type`:

| `type`         | Routing                                                 |
|----------------|---------------------------------------------------------|
| `user`/`assistant`/`reasoning`/`compact_boundary` | save DB + emit `chat:message` |
| `stream_event` | forward to frontend for live typing (`chat:partial`)   |
| `result`       | extract metadata + emit `chat:stream-finished`          |
| `system_init`  | emit MCP-failure notification if any                    |
| `rate_limit`   | rate-limit snapshot per account + `rate_limit` stream event |
| `notification` | toast (`notification` stream event)                     |
| `background_work` | the run's background tasks, via presence (list opened from the composer, badge on the tool) |
| `engine_status` | the turn's retry status, via presence (§2.3a)          |
| `prompt_accepted` | save the message sent mid-turn where it was taken in, split the checkpoint (§2.3b) |

`background_work` carries the COMPLETE list of running tasks each time; a
task missing from it has ended. Build it with `BackgroundTaskTracker`
(`adapters/background-tasks.ts`) rather than by hand — it keeps start times,
links each task to the tool call that started it, and reports how tasks
ended. Mark a task `canReadOutput` / `canStop` only when the adapter
implements `readBackgroundOutput` / `stopBackgroundTask` for it. An adapter
that implements `moveToBackground` gets a "Move to background" button on every
command and agent the turn waits on.

> **Strict rule:** do not invent new types. If an SDK has an event that
> needs to be propagated, **extend** the union in
> `shared/types/unified/stream.ts` first, teach `stream-manager` how to
> route it, and only then emit it from the adapter.

### 2.3a Engine activity status — retries and silence (mandatory)

A turn that is not progressing must say why. Every SDK retries a failed model
request (rate limit, overload, no response, dropped connection) by itself, and
every one announces it in its own dialect. Dropping those announcements is how
a free-tier OpenCode model sat on a bare spinner for an hour, and how a Codex
turn died on the first transient blip (§10.29). So:

1. **Map the SDK's retry signal to `engine_status` — nothing else.** Build it
   with `engineRetryStatus(sessionId, { attempt, maxAttempts, delayMs | retryAt,
   error, httpStatus })` from `$shared/utils/engine-status`. Pass whatever the
   SDK gives you; leave out what it doesn't (`null` renders as "unknown"). Never
   write the user-facing wording yourself — `describeProviderError` labels the
   cause and `describeEngineActivity` renders the line, so every engine reads
   the same: "Rate limited, retrying (attempt 3 of 10) in 17s". That copy is
   plain punctuation (no em dash) and wraps instead of truncating in a narrow
   chat; change it only in `describeEngineActivity`, never per engine.

   | Engine | Native signal | Cause comes from |
   |---|---|---|
   | `claude-code` | `system/api_retry` | `error` + `error_status` (null = no HTTP response) |
   | `codex` | top-level `error` "Reconnecting... n/m (…)" | the parenthesised cause |
   | `qwen` | `system/retry` with `attempt` | last `qwen-code.api_error` in the chat file |
   | `copilot` | `model.turn_retry` (untyped) | the preceding `model.call_failure` |
   | `pi` | `auto_retry_start` | `errorMessage` |
   | `cline` | `status-notice`, `metadata.kind === 'provider_error_retry'` | `metadata.providerError` |
   | `opencode` | `session.status` `{ type: 'retry' }` | `message` |
   | `grok-build` | `onConnectionStateChange` `reconnecting` (per send, `local` options) | `trigger.stallAborted` → no response, else a connection problem |

2. **A retry notice is never fatal.** If the SDK reports retries through an
   error-shaped event (Codex), recognise the notice and keep streaming; only the
   SDK's real terminal failure ends the turn.
3. **Don't wait out a retry that cannot help.** When the SDK will honour any
   delay (OpenCode, Qwen), check `retryGiveUpMessage({ delayMs, error })`: an
   exhausted quota, or a delay past `RETRY_WAIT_LIMIT_MS` (60s), ends the turn
   with that message — and stops the SDK's session, which would otherwise keep
   hitting the provider in the background. SDKs that already fail fast on a long
   `retry-after` (Claude, Copilot, Pi) need nothing extra.
4. **Silence is the stream manager's job, not yours.** With nothing from the
   engine for `ENGINE_SILENCE_MS` (45s) while no tool is running, the user isn't
   being asked anything and no background work is pending, the stream manager
   reports "No response from the model for …" by itself. That covers SDKs with
   no retry signal and providers that never answer. Do not add per-adapter
   timers for it.
5. **A stream that ends without its terminal event is an error.** If the SDK's
   event channel closes before the turn's completion signal (a server that died
   or restarted), throw — do not let the turn finish as an empty success. Turn
   off SDK auto-reconnects that cannot replay what was missed (OpenCode passes
   `sseMaxRetryAttempts: 1`). Likewise a run that *returns* an error status
   instead of throwing (Grok Build `RunResult.status === 'error'`) must throw.
6. **Sub-agent retries stay inside the sub-agent.** `scopeToParentTool()` drops
   `engine_status` like every other turn-level output.

The status is transient: the stream manager keeps the latest one on the stream
(`StreamState.engineStatus`), clears it on the engine's next output, and
publishes it through presence (`projects:presence-updated` → `engineStatus`), so
every device and a refreshed tab show it. The chat renders it in
`LoadingIndicator.svelte`. Pin the mapping with a case in
[`adapters/engine-status.test.ts`](../adapters/engine-status.test.ts), using a
payload captured from the real SDK against a provider that answers 429 / 503.

#### Parent-tool activity contract (`Agent` / `Workflow`)

Nested activity is still ordinary `AssistantMessage` / `UserMessage` output;
its placement is determined by `message.parent.toolUseId`.

The following invariants are mandatory:

1. Emit the parent tool message before any child activity.
2. Set every child message's `parent.toolUseId` to the parent tool call id
   before yielding it. Never emit a root-shaped child and patch it later.
   This covers **every** message kind — `reasoning` included. Route child
   output through `scopeToParentTool()` (`adapters/parent-scope.ts`) instead of
   tagging per constructor: it scopes by output type, so a kind you forgot
   cannot reach the root. A sub-agent's thinking once leaked into the main chat
   because one converter tagged `assistant`/`user` but hard-coded `null` on
   `reasoning`.
3. Keep top-level tool results at `parent.toolUseId = null`; the id of the tool
   they answer belongs on the inner `tool_result.toolUseId`.
4. Do not forward nested text/reasoning `stream_event` deltas unless the
   protocol can carry their parent id. Suppress them and emit the finalized
   parent-tagged message instead. `scopeToParentTool()` drops them (and every
   other turn-level output: result, init, rate limit, notification).
5. When activity comes from a side channel, merge it with the SDK stream using
   a push queue. Use the source's native notification mechanism (for example
   filesystem change events for JSONL transcripts), not interval polling.
6. Preserve source timestamps and byte/file offsets so events retain their
   actual order and are emitted exactly once.
7. Keep the merged stream open until the parent run reports a terminal status,
   then perform one final drain and release watchers/listeners on success,
   cancellation, and error.

The frontend groups parent-tagged messages directly into `subActivities`.
They must never claim a root `stream_event` placeholder; doing so produces a
visible root-to-child jump even though the persisted DB relation is correct.
See §10.15 and frontend-and-chat §6.5.

### 2.3b Messages sent mid-turn — `steer` (mandatory)

What the user sends while a turn runs joins it, alike on every engine. The
composer holds it (`backend/ws/chat/composer.ts`) and the stream manager hands
it over at a **step boundary** only — every tool call of the turn has its
result, or the turn has ended (`endsStep` / `atStepBoundary` in
`stream-manager.ts`) — so a running command or an open question is never cut
short. A message sent for another engine, model, account, reasoning level or
Profile cannot join: the turn is ended at the boundary instead and the message
starts the next one.

The stream manager frames it (`frameSteered`): the message marked as sent
while the engine worked, followed by what to do — answer it, then carry on
with the earlier request. Given the message bare, every model but Claude's —
whose CLI wraps it itself — took it as a new request and dropped the task it
was in the middle of. It travels without the memory and environment note a
turn starts with: the running turn has them, and repeated they buried the
message so a small model still stopped. Adapters pass the prompt as it is.

`steer(owner, delivery)` then puts it into the run so the model reads it at
its next step, and the run yields `{ type: 'prompt_accepted', deliveryId }`
when the engine has it — before any output that answers it. That event, not
the send, is when the message is saved and a new checkpoint starts. Return
false only when the run takes no more input (it ended): the composer starts
the message as a new turn.

How each engine takes it in is the adapter's business; the outcome must not
differ:

| Engine | Takes it in by | Accepted on |
|--------|----------------|-------------|
| Claude | writing it to the held-open prompt (the CLI folds it in after the tool results) | its `--replay-user-messages` echo |
| Copilot | `session.send({ mode: 'immediate' })` | the `user.message` carrying the id `send` returned |
| Qwen | `query.interrupt()` mid-turn, then writing it as the next prompt of the same process | the write |
| OpenCode | `sessions.prompt({ delivery: 'steer' })` — OpenCode hands it to the model at its next step, or starts the session again once idle | `session.inbox.delivered` for the prompt's inbox id |
| Codex, Cline, Grok Build, Pi | stopping the run's model request and running it from the same session (`restartingRuns`, `adapters/steering.ts`) | the next run starting |

Keep what was handed over in a `RunInbox` on the run and close it when the run
stops taking input, so a late delivery is refused rather than lost. A run
stopped to take a message did not end a turn: drop its `result`.

### 2.4 `EngineQueryOptions`

```ts
interface EngineQueryOptions {
  projectPath: string;
  prompt: UserMessage;
  resume?: string;              // SDK session id for resume / fork
  forkSession?: boolean;
  maxTurns?: number;
  providerSlug: string;         // 'anthropic', 'openai', etc — required for opencode
  modelId: string;              // 'claude-opus-5', 'gpt-5', etc
  reasoningEffort?: string;     // native reasoning/thinking level for this turn
  includePartialMessages?: boolean;
  abortController?: AbortController;
  accountId?: number;           // override credential for a single stream
  mcpContext?: McpExecutionContext; // { projectId, chatSessionId, streamId }
}
```

`mcpContext` is bound into the MCP handler so a tool call from project A
**cannot** write into project B. Always forward it: see `claude/stream.ts`
calling `getEnabledMcpServers(options.mcpContext)`.

Engines that reach MCP over the HTTP bridge instead of in-process forward the
same context to their config builder — `getCodexMcpConfig(filter, mcpContext)`
and friends — which writes it into the bridge URL for `handleMcpRequest` to bind.
Skipping it does not fail loudly: the handler falls back to the most recently
started stream, so tool calls land in whichever project the user most recently
prompted in. See `backend/mcp/README.md` → "Who is calling".

`reasoningEffort` is an **opaque, native-per-engine token** — there is no
cross-engine normalization. The adapter that produced the level in
`models.ts` is the one that consumes it in `stream.ts`; every other layer
(stream-manager, WS, frontend) just carries the string. `undefined` means
"no explicit choice" → the engine's own default applies. See §2.4a.

### 2.4a Reasoning effort — `EngineModel.capabilities.reasoningControl`

A model may advertise a reasoning/thinking control from its `models.ts`:

```ts
interface ReasoningControl {
  levels: { value: string; label: string }[];  // ordered low → high
  default: string;                             // mirrors the engine default
}
```

Rules:

- **Capability-driven, not hardcoded.** The picker renders a level selector
  **only** when the selected model carries `capabilities.reasoningControl`.
  Omit the field and the UI hides the control entirely — that is how Qwen,
  OpenCode, and Cline stay knob-less without a single `if (engine === …)`
  anywhere in the frontend.
- **Levels are the SDK's own vocabulary.** Don't invent a shared
  `low|medium|high` scale. Use `toReasoningOptions([...])` from
  `$shared/constants/engines` to attach labels; `reasoningLevelLabel()` maps the
  known tokens (`off`, `auto`/`adaptive`, `minimal` … `max`) and capitalizes
  anything it doesn't recognise.
- **Derive from the catalog when the SDK reports it.** Copilot reads
  `supportedReasoningEfforts` / `defaultReasoningEffort` off `Model`, Pi
  reads `getSupportedThinkingLevels(model)`, Grok Build reads the model's
  `ModelParameterDefinition`. Only static catalogs (Claude, Codex) hardcode
  the list.
- **The adapter clamps.** `streamQuery` must treat the incoming token as
  untrusted — an unknown/stale value falls back to the engine default rather
  than being forwarded to the SDK.

Where each engine's knob lives:

| Engine        | SDK knob                                | Levels                                     |
|---------------|-----------------------------------------|--------------------------------------------|
| `claude-code` | `thinking` + `effort` on `query()`      | per model from the static catalog, out of `off, auto, low, medium, high, xhigh, max` — no `off` where the model rejects disabled thinking, no `xhigh` before Opus 4.7 (`resolveClaudeReasoning` gates the value; `off` → `thinking: { type: 'disabled' }`, `auto` → adaptive with no `effort`) |
| `codex`       | `modelReasoningEffort` (thread option)  | per model from the static catalog: `low…xhigh`, `low…max` or `low…ultra` (`resolveCodexEffort` gates the value) |
| `copilot`     | `inference.reasoningEffort`             | from `Model.supportedReasoningEfforts` (dynamic) |
| `pi`          | agent `thinkingLevel`                   | from `getSupportedThinkingLevels(model)` (dynamic; `clampThinkingLevel` on apply) |
| `grok-build`      | `ModelSelection.params[]`               | from the model's reasoning-ish `ModelParameterDefinition` (dynamic) |
| `qwen`        | `effort` on `query()`                   | `low…xhigh` only when the `/models` entry lists `reasoning_effort` in `supported_parameters` (OpenRouter); hidden on DashScope/Fireworks |
| `cline`       | `thinking` + `reasoningEffort` on `Agent` | per model from the catalog's `reasoningOptions` (dynamic): `off` (toggle or `none` effort), `auto`, the advertised `minimal…max` tiers, `on` for toggle-only; budget-only models get none (`resolveClineReasoning` gates the value) |
| `opencode`    | — (none exposed)                        | no `reasoningControl` → selector hidden    |

Grok Build is the one engine whose token is **not** a bare level: it encodes the
model-parameter id as `"<paramId>::<value>"` so `stream.ts` can rebuild a
`ModelSelection.params` entry without re-fetching the catalog. If a future SDK
needs more than a level name, follow that shape rather than adding a new field
to `EngineQueryOptions`.

### 2.5 What an adapter **MUST NOT** do

- ❌ Call `ws.emit.*` — that is the stream-manager's job.
- ❌ Touch chat / message DB (`messageQueries`, `sessionQueries`) —
  persistence belongs to the stream-manager. Adapters **may** read
  credentials via `engineQueries`.
- ❌ Mutate `process.env` or call `process.chdir()` — pass env & cwd via
  SDK options. Many projects stream concurrently.
- ❌ Define shared types inline — extend `shared/types/unified/*`.
- ❌ Use `console.*` — use `debug` from `$shared/utils/logger` with
  category `'engine'`, `'chat'`, or `'mcp'`.
- ❌ **Build a new MCP HTTP server for the adapter.** Use the existing
  `backend/mcp/internal/remote-server.ts` and add a `getXxxMcpConfig()` helper in
  `backend/mcp/internal/config.ts` returning the URL in the engine's expected
  shape. New MCP servers are added via `defineServer()` — never via a
  parallel HTTP listener.
- ❌ **Create per-account isolated home directories** to multiplex two
  accounts into the same CLI's shared dotfile. Snapshot the CLI's auth
  file into `engine_accounts.credential` on login; write the chosen
  account's snapshot back into the shared location on switch. See §10.13.

### 2.6 Standard files in each adapter

Adapters follow a fixed file taxonomy. **Mandatory** files exist in every
adapter; **optional** files may be omitted, but when present they MUST use
the canonical name below — never a synonym (`auth.ts`, `provider-catalog.ts`,
etc.). This keeps `git grep` and the README's quick-reference rows usable.

```
adapters/<name>/
├── index.ts                ← MANDATORY  re-exports only, NO logic
├── stream.ts               ← MANDATORY  class implements AIEngine
├── models.ts               ← MANDATORY  static EngineModel[] OR dynamic fetcher
├── message-converter.ts    ← MANDATORY  SDK message → EngineOutput (pure)
├── error-handler.ts        ← MANDATORY  SDK error → user-facing string
├── credential.ts?          ← OPTIONAL   credential parse / auth-blob swap (codex, qwen)
├── environment.ts?         ← OPTIONAL   env / dotfile setup (claude, qwen)
├── host.ts?                ← OPTIONAL   in-process host lifecycle + config file (opencode)
├── turn.ts?                ← OPTIONAL   event stream → one turn's EngineOutput (opencode)
├── config.ts?              ← OPTIONAL   runtime config builder (opencode)
├── presets.ts?             ← OPTIONAL   multi-provider/region preset catalog (qwen, opencode)
├── session-store.ts?       ← OPTIONAL   on-disk session lookup for a native fork (qwen)
└── session-fork.ts?        ← OPTIONAL   on-disk session fork workaround (codex)
```

Naming rules — strict, even when an SDK's local jargon differs:

| File              | Owns                                                                  |
|-------------------|-----------------------------------------------------------------------|
| `credential.ts`   | Parse `engine_accounts.credential` (JSON wrapper or raw key); for shared-CLI engines, materialise the auth-blob into the dotfile and snapshot it back. **Never** name this `auth.ts` — credentials are the unified concept (see §10.13). |
| `error-handler.ts`| Export `handleStreamError(error: unknown, ...): void` that swallows abort errors and re-throws everything else as a sanitised `Error`. Required even when the body is short — `OpenCodeEngine` previously inlined ~50 lines into the catch block; that pattern is no longer accepted. |
| `presets.ts`      | Multi-provider/region picker catalog (Qwen's DashScope/OpenRouter/Fireworks; OpenCode's models.dev cache). Multi-provider engines that lacked a `presets.ts` (OpenCode used to call this `config.ts`) have been migrated. |
| `config.ts`       | Runtime config builder ONLY — turning DB providers + accounts into env vars / spawn options. Catalog data goes in `presets.ts`. |

Important conventions:
- `message-converter.ts` is generally pure. If you need per-stream state
  (e.g. tracking "is the reasoning block already closed?"), expose a
  **factory** `createSdkMessageConverter()` returning a stateful converter
  — see Claude.
- Tool names **must** be canonicalised via `toCanonicalToolName(...)`
  (`shared/types/unified/tool.ts`) so the frontend renders the same UI for
  tools that have different names across SDKs.
- `cancel()` targeting: act **only** on `this.runs.select(owner)`. Never fall
  back to "the runs that are left" when the owner is gone — the caller named a
  stream that already ended, and the runs that are left belong to other chats
  (see invariant 2 and `adapters/run-registry.test.ts`).
- `cancel()` ordering: **abort the local controller first**, **then** RPC
  to the SDK/server. RPCs can hang; the local abort cuts the `for await`
  loop deterministically. Release shared resources **after** the RPC, or
  they can be torn down mid-call. See
  `OpenCodeEngine.stopRuns`, `ClaudeCodeEngine.stopRuns`,
  `CopilotEngine.stopRuns`.
- Dynamic-catalog fetchers in `models.ts` MUST return `EngineModel[]` and
  never fall back to a stale or curated catalog. Do **not** return `null`.
  `fetchQwenModels` returns `[]` on failure so the picker renders empty;
  `fetchOpenCodeModels` waits out the catalog's asynchronous load and then
  THROWS with the reason, so the picker shows it with a Retry button instead
  of an empty list.
- `stream.ts` materialises the user's artifacts at stream start: call
  `syncSkills(...)` then `syncEngineArtifacts(...)` (and, for prompt-scoped
  engines, prepend `buildArtifactsPromptContext(...)` to the prompt) from
  `backend/engine/artifact-sync.ts`. These are shared helpers, **not** files in
  the per-adapter taxonomy — the adapter only calls them. See §8.3.

---
