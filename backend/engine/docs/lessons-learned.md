[← Engine adapter guide](../README.md)

## 10. Lessons learned — pitfalls when authoring a new adapter

These notes come from building the `copilot` adapter. Each item has been
gotten wrong at least once — keep this mental checklist in your head when
writing the next adapter.

### 10.1 Both tool name **and** tool input must be canonicalised

`toCanonicalToolName()` only guarantees the tool name does not become
`Unknown:*`. That is **not enough**: tool UI components (`Bash`, `Read`,
`Edit`, …) read specific fields (`command`, `filePath`, `oldString`, …).
Other SDKs use `snake_case` (`file_path`, `old_str`) or even bundle
multiple subcommands under a single name (e.g. Copilot's
`str_replace_editor` → split into `view`/`create`/`str_replace`/`edit`/`insert`).

The pattern used in `copilot/message-converter.ts`:

```ts
// 1. Map raw name → canonical UI name (snake → PascalCase + dispatch subcommand).
const COPILOT_TOOL_NAME_MAP: Record<string, string> = { 'bash': 'Bash', ... };
function mapCopilotToolName(rawName, mcpServerName) { ... }

// 2. Per-tool normaliser: takes Record<string, unknown>, returns canonical shape.
function normalizeReadInput(raw): ReadInput {
  // path → filePath, view_range:[s,e] → offset/limit, etc.
}

// 3. Dispatcher called from buildToolUseBlock.
function normalizeCopilotToolInput(canonical, raw) {
  switch (canonical) { case 'Read': return normalizeReadInput(raw); ... }
}
```

If only the name mapping is done, the UI still picks the right component
but the fields are `undefined` → the user sees an empty block. Always
install **both** layers.

### 10.2 Filter the SDK's "harness tools"

Some SDKs emit internal tools used for model↔harness coordination that
**must not** appear in chat (intent reporting, task-completion markers,
internal documentation). Examples from Copilot CLI: `report_intent`,
`task_complete`, `propose_work`, `fetch_copilot_cli_documentation`.

Strategy: filter at the adapter boundary, do not render `Unknown:*`. See
`copilot/message-converter.ts::IGNORED_COPILOT_TOOLS` +
`isIgnoredCopilotTool()`. Drop **both sides**: the tool_use (in
`convertAssistantMessage`) **and** the tool_result that arrives later (in
`convertToolComplete`) — if you only drop one side, the UI either gets an
orphan result without a tool or an orphan tool without a result.

### 10.3 One `tool_use` per `AssistantMessage`

The convention used by Claude and OpenCode: each assistant message that
reaches the frontend has **at most one** `tool_use` block. SDKs like
Copilot CLI may send a single `assistant.message` with many `toolRequests`
— the adapter must split it.

Pattern:
```ts
const blocks: AssistantContentBlock[] = [];
if (data.content) blocks.push({ type: 'text', text: data.content });
for (const req of visibleToolRequests) blocks.push(buildToolUseBlock(req));

const messages = blocks.map((block, idx) => ({
  type: 'assistant',
  messageId: blocks.length === 1 ? baseId : `${baseId}:${idx}`,
  content: [block],   // one block per message
  ...
}));
```

If violated, the frontend `message-grouper` still works but Compact mode
and the tool layout do not stitch correctly.

### 10.4 Buffer messages until the usage event arrives

In many SDKs (Copilot included), `assistant.usage` is a **separate** event
that arrives **after** `assistant.message` for the same turn iteration.
If the adapter yields the message immediately, the `usage` field is
always `null` in the DB and in the token-cost dashboard.

Buffering pattern in `copilot/message-converter.ts`:

```ts
// State:
pendingMessages: UnifiedAssistantMessage[];
lastUsage: AssistantUsageData | null;

// convertAssistantMessage: push to pending, return what was already flushed.
state.pendingMessages.push(...messages);
return flushPending(state);   // flush old queue, leave the new ones waiting

// captureUsage: attach to the last pending, then flush.
state.pendingMessages.at(-1)!.usage = mapUsage(data);
return flushPending(state);

// flushPending also has a fallback: if a pending message still has
// usage == null but state.lastUsage is set, fill it in. This covers
// turns where the SDK emits assistant.message after assistant.usage,
// or tool-only iterations whose usage event landed earlier.
//
// Defensive flush at tool.execution_complete, turn_end, session.idle —
// preserve ordering even when the SDK sends events out of order.
```

The `lastUsage` state is also kept around to build the aggregate
`ResultEvent` at `session.idle` — that is the **per-stream** usage, not
per-message.

### 10.5 `tool_use.result: null` is **expected** before render

When inspecting raw adapter output (e.g. logs or DB rows before render),
`tool_use` blocks always carry `result: null`. That is **correct**: the
tool_result arrives as a synthetic `UserMessage` with `toolUseId`. The
frontend `message-grouper.ts` (via `processToolMessage` + `toolUseMap`)
attaches it at display time.

Do not try to perform that stitching in the adapter — if you do, the
`stream-manager` loses the chance to persist the tool_result as its own
DB row, and resume-session breaks.

**Sharp edge — `parent.toolUseId` MUST be null on the synthetic
UserMessage.** The toolCallId belongs only on the inner `tool_result`
block, never on the message-level `parent.toolUseId`. The frontend
grouper interprets any user message with `parent.toolUseId !== null` as
a **sub-agent message** (i.e. one emitted from inside an `Agent` /
`Task` tool execution): if the parent id matches an Agent tool it goes
into the sub-agent activity bucket, otherwise it is silently dropped.
Setting `parent.toolUseId = data.toolCallId` therefore makes the
tool_result invisible to the UI and `tool_use.result` stays null after
render.

```ts
// ✅ correct — top-level tool_result (Claude, OpenCode, Copilot)
parent: { messageId: null, sessionId: null, toolUseId: null }

// ❌ wrong — frontend grouper drops this as a "sub-agent" message
parent: { messageId: null, sessionId: null, toolUseId: data.toolCallId }
```

Only set `parent.toolUseId` when the message is genuinely a child of an
`Agent` / `Task` tool execution (e.g. the OpenCode Task adapter passes
`parentToolUseId` through `convertToolResultOnly`). For raw
`tool.execution_complete` events at the top of the loop, leave it null.

### 10.6 Enable the SDK's streaming flag explicitly

Some SDKs default to emitting only the final message. For delta/partial
streaming you must set the SDK-specific flag:

- Copilot: `events: { streaming: true }` in `CreateSessionOptions` & `ResumeSessionOptions`.
- OpenCode: `partial: true` in chat options.
- Claude: `includePartialMessages: true` (already on by default in
  `ClaudeCodeEngine.streamQuery`).

Without the flag, the UI shows text "all at once" — the symptom is
identical to an adapter that forgot to emit `StreamLifecycleEvent` /
`TextDeltaEvent`, so check the flag first before debugging the converter.

### 10.7 Pair `start`/`stop` lifecycle for reasoning

The frontend stream-manager renders reasoning in a separate bubble
**only** while `StreamLifecycleEvent { reasoning: true, event: 'start' }`
is open. Always emit `stop` when reasoning ends (or when assistant text
begins — the two are mutually exclusive in the UI). See
`copilot/message-converter.ts::convertReasoningDelta`, which flushes the
text stream before opening the reasoning stream.

### 10.8 Event-order debug workflow

If chat output looks weird, log the raw `SessionEvent` per stream before
the converter. The canonical Copilot order is:

```
session.start
assistant.turn_start
[assistant.reasoning_delta...]    assistant.reasoning
[assistant.message_delta...]      assistant.message     assistant.usage
                                                        tool.execution_start
                                                        tool.execution_complete
[loop back to reasoning/message for the next turn iteration]
assistant.turn_end
session.idle
```

From here it is easy to trace: if `usage` is always null, buffering is
wrong. If you see orphan tool_results, the ignored-tools filter is not
consistent on both sides. If text appears all at once, the SDK streaming
flag is off.

### 10.9 Per-stream account override when the SDK takes the credential at construction

Most SDKs accept env vars per-call (Claude) or read them from the
subprocess environment (OpenCode). The Copilot client takes a GitHub token
at construction — but that token only authenticates the runtime process
(and the model listing). Each session carries its own identity:
`github.token` in the session options is resolved by the runtime into the session's
login, plan, endpoints and quota, independently of the client's token.

Pattern in `copilot/stream.ts`:

```ts
async initialize(accountId?: number): Promise<void> {
  if (this._isInitialized) return;   // one client per instance, whatever the account
  const account = resolveCopilotAccount(accountId);
  this.client = new CopilotClient({ github: { token: account.credential }, ... });
  ...
}

async *streamQuery(options) {
  const auth = sessionAuth(options.accountId);   // { token } of THIS stream's account
  if (!this._isInitialized) await this.initialize(options.accountId);
  const baseConfig = { github: auth, ... };     // on create AND resume
  ...
}
```

Until the 1.0.16 bump the adapter instead disposed and rebuilt the client
whenever a stream named a different account. `dispose()` stops **every** run
on the instance, so switching accounts in one chat aborted every other
Copilot chat streaming in the same project. Prefer a per-session credential
whenever the SDK has one; rebuilding a shared client is a cross-chat side
effect even when it looks like a local one.

The frontend wiring is shared with Claude (single-account-list engines —
see §6.2): both stores expose the same API, so `EngineModelPicker.svelte`
uses one derived `accountsForEngine` and one dropdown. To add a fourth
adapter that follows this same pattern, just add a branch in the four
derived values and the `$effect` blocks; do not duplicate the dropdown.

If you forget the per-stream override path, the chat input appears to
honour the account picker but the engine actually streams against the
last initialised credential — silently using the wrong PAT/quota.

### 10.10 Fork session — native API vs. on-disk workaround

The multi-branch checkpoints feature requires that **every** resume
spawn a fresh session id, so the engine continues from that point
**without** mutating the original session's history. Each adapter wires
it differently, but the contract is the same: fork unconditionally on
resume.

| Adapter   | How                                                                                          |
|-----------|----------------------------------------------------------------------------------------------|
| Claude    | Pass `forkSession: true` in the SDK options on every call — native.                          |
| OpenCode  | Call `host.sessions.fork({ sessionID: resume })` on every resume — native; the fork carries the source's history. |
| Copilot   | Call `client.rpc.sessions.fork({ sessionId: resume })` on every resume — native (added in `@github/copilot-sdk` 1.0.0-beta.4; still marked `@experimental` in `@microsoft/copilot-sdk` 2.0.13, so keep the fallback-to-plain-resume path). |
| Codex     | **No native API yet** — fork by copying the rollout JSONL FILE on every resume.              |
| Qwen Code | Pass `resume` + `forkSession: true` on every resume — native since `@qwen-code/sdk` 0.1.17 (CLI `--fork-session`); plain resume when the source chat is gone (see §10.25). |
| Pi        | `SessionManager.forkFrom()` on the on-disk JSONL tree (in Clopen's isolated sessions dir) — native, on every resume. |
| Cline     | **No session store at all** (stateless `Agent`) — the adapter reconstructs branch history in memory and forks by copy. See "In-process, session-less SDKs" below. |

> **Sharp edge — fork is NOT gated on `EngineQueryOptions.forkSession`.**
> The `forkSession` field exists on the type but the stream-manager
> never sets it; Claude/OpenCode hard-code their fork call. Every other
> adapter must do the same. If you only fork "when forkSession is true"
> the same session id is reused across every turn (visible in persisted
> assistant messages) and downstream branch logic breaks.

The remaining on-disk workaround (Codex) follows this
shape — copy the state, replace the source id with a fresh one, then
resume against the fork. Get the on-disk layout wrong and `sessionStateExists()` silently returns false on
every turn, the fork block is skipped, and the engine resumes the
original session — exactly the symptom multi-branch checkpoints
surface as.

**Codex — single rollout JSONL in a date-tree.** The thread id is in
the filename, not a directory name:

```
<CODEX_HOME>/sessions/<YYYY>/<MM>/<DD>/rollout-<TIMESTAMP>-<thread_id>.jsonl
```

where `<CODEX_HOME>` is Clopen's isolated `{clopenDir}/engine/codex/user/` (§10.19),
**not** `~/.codex` — the helper reads it via `getCodexHomeDir()`, so it
tracks the isolated dir automatically.

The fork helper walks the date-tree to find the source by
`-<thread_id>.jsonl` suffix, copies it into TODAY's `YYYY/MM/DD` dir
under a new `rollout-<now>-<forkId>.jsonl` filename, and replaces every
occurrence of the source id (UUIDs don't collide with other content in
the file). Earlier versions of `codex/session-fork.ts` mistakenly
assumed a directory layout (`<CODEX_HOME>/sessions/<thread_id>/`) — the
result was a permanently-broken fork because `sessionStateExists()`
never matched. If you change the helper, watch for that regression.

```ts
// codex/stream.ts (resume path) — fork on EVERY resume.
let resumeId = resume;
if (resume && sessionStateExists(resume)) {
  const forkId = crypto.randomUUID();
  if (forkCodexSessionState(resume, forkId)) {
    resumeId = forkId;
  }
}
// then pass resumeId to the SDK's resume entry point.
```

**Qwen Code still needs the layout, even with a native fork.**
`--fork-session` on a missing source exits the CLI, so
`qwen/session-store.ts` checks the chat exists before asking for a fork. The
chat id is the filename basename; the parent directory is derived from the
project's cwd via the CLI's `sanitizeCwd()`
(`cwd.replace(/[^a-zA-Z0-9]/g, '-')`, lowercased on win32):

```
<QWEN_RUNTIME_DIR>/projects/<sanitized-cwd>/chats/<sessionId>.jsonl
```

where `<QWEN_RUNTIME_DIR>` is Clopen's isolated `{clopenDir}/engine/qwen/user/`
(§10.19), **not** `~/.qwen` — both the env var and the store
(`getQwenRuntimeDir()`) resolve to the same base, so they stay in sync. Get it
wrong and every resume silently skips the fork.

The expected effect, observable by logging the session/thread id per
turn:

```
turn 1   user → assistant   sessionId: A
turn 2   user → assistant   sessionId: B   (forked from A)
turn 3   user → assistant   sessionId: C   (forked from B)
```

Every assistant message carries its **own** session id. Reusing the
same id across turns is the symptom that forking is gated or skipped.

**In-process, session-less SDKs (Cline) — copy-on-branch in memory.**
Some SDKs expose only a stateless run loop (`@cline/sdk`'s `Agent`) with
**no** host-owned session store — nothing on disk, nothing keyed by a
session id. The adapter reconstructs branch history itself, and the fork
contract is unchanged: **every turn mints a fresh session id and stores its
resulting transcript under that new id; a resumed turn restores the parent
id's transcript and NEVER overwrites it.** Because each conversation node
then owns a unique id, `resume` (= the branch point's `parent.sessionId`,
derived by the stream-manager) selects exactly one ancestor, so sibling
forks (A→B→C vs A→B1→C1) stay isolated.

```ts
// cline/stream.ts — resume path
const priorMessages = resume ? this.sessions.get(resume) : undefined;
const sessionId = crypto.randomUUID();               // ALWAYS new — never reuse `resume`
// … agent.restore(priorMessages) + agent.continue(userMsg), or agent.run() when fresh …
this.sessions.set(sessionId, [...result.messages]);  // store under the NEW id; do NOT mutate the parent entry
```

The trap that produced the classic checkpoint bug during Cline bring-up:
keying the transcript by an id that's **reused** across turns
(`sessionId = resume ?? uuid`, then `sessions.set(resume, …)`) overwrites
the one shared entry — so after an undo+continue the forked branch restores
the **sibling** branch's tail and answers with the wrong history. The tell
is identical to the on-disk case: **every persisted assistant message shares
one session id.** Bound the map (FIFO) so a long-lived project engine can't
grow unbounded — evicting an old entry only degrades a *very* old fork to
"no context", the same graceful fallback as a cross-restart resume (the
in-memory map is empty after a restart, so `resume` misses and the turn
starts fresh). This is the one real limitation of the session-less approach,
and it's unavoidable: adapters **must not** read the message DB themselves
(§2.5), so cross-restart branch context can't be rebuilt.

When an SDK eventually adds a native `forkSession` (or equivalent), the
migration is a one-liner: delete that adapter's `session-fork.ts`, drop
the fork block in `stream.ts`, and pass the SDK flag the same way
Claude, OpenCode, and Copilot already do. The `// TODO` comment at the
top of each `session-fork.ts` pins the migration target.

### 10.11 Reset `currentAccountId` in `dispose()`

Whenever you track per-init state on the engine (e.g.
`currentAccountId`, cached models, the SDK client itself), reset every
field in `dispose()`. A half-disposed engine that still reports
`isInitialized = false` but holds a stale `currentAccountId` will short-
circuit the next `initialize(accountId)` call and reuse the wrong
credential.

```ts
async dispose(): Promise<void> {
  await this.cancel();
  if (this.client) await this.client.stop();
  this.client = null;
  this.modelsCache = null;
  this.currentAccountId = null;     // ← do not forget
  this._isInitialized = false;
}
```

### 10.12 Reuse the existing MCP HTTP infrastructure — never build a new bridge

`backend/mcp/internal/remote-server.ts` already mounts every server registered via
`defineServer()` as a **Streamable HTTP MCP** endpoint at
`http://localhost:<port>/mcp`. OpenCode consumes it via
`getOpenCodeMcpConfig()`. Tool handlers run **in-process** in the Clopen
backend — there is no subprocess, no per-engine HTTP listener, no
per-stream MCP path. Project context propagates via
`projectContextService` (AsyncLocalStorage with a `mostRecentActiveStream`
fallback when the transport doesn't preserve the context).

When you add an engine whose CLI/SDK accepts a streamable-http MCP URL
(e.g. Codex, Copilot):

1. Add a sibling helper next to `getOpenCodeMcpConfig()` —
   `getXxxMcpConfig()` — that returns the **same** URL in the engine's
   expected shape (Codex format: `{ '<server-name>': { url: '...' } }`;
   Copilot format: `{ '<server-name>': { type: 'http', url: '...', tools: [...] } }`).
   The engine sees every enabled MCP server (`browser-automation`,
   `weather-service`, …) as one logical MCP server namespace exposing all
   the tools.

   **Naming conventions for the helper** (mirror the existing two so the
   reviewer doesn't ping you twice):
   - Use the SDK's **exported type** for the return shape if one exists
     — e.g. Copilot's `MCPHTTPServerConfig` from `@microsoft/copilot-sdk`.
     Define a local type when the SDK doesn't export one (Codex), or when
     the entry carries fields Clopen depends on (OpenCode's
     `OpenCodeMcpServerConfig` in `backend/mcp/shared/opencode-config.ts`,
     which pins `codemode: false` — see §10.17).
   - Reuse the `'clopen-mcp'` namespace key. Don't invent a new one
     per engine — the tool-name resolver below depends on it.
   - In the adapter, name the local variable holding the helper's return
     value **`mcpConfig`**, not `mcpServers`. The latter shadows both the
     SDK's config field name AND the registry exported from
     `backend/mcp/internal/config.ts`, and reads as a bug at the call site.

2. Use `resolveOpenCodeToolName()` (in `backend/mcp/internal/config.ts`) on
   incoming tool names; it strips the `clopen-mcp_` / `clopen-mcp-`
   prefix and reverse-maps to `mcp__<server>__<tool>`. The same helper
   works for any engine that uses the same naming convention.

   **Engines DO NOT agree on the prefix separator.** OpenCode joins the
   server-config key to the tool name with `_` (`clopen-mcp_open_new_tab`);
   Copilot joins with `-` (`clopen-mcp-open_new_tab`); Codex emits a bare
   tool name and carries the server name separately on the event payload.
   `resolveOpenCodeToolName()` strips **both** `clopen-mcp_` and
   `clopen-mcp-` prefixes for this reason. If a new engine introduces yet
   another separator, extend the prefix list in that helper — do **not**
   add a parallel resolver in the adapter.

   The symptom of skipping this step is a tool that renders in the UI
   with the doubled-up name `mcp__clopen-mcp__clopen-mcp-<tool>` instead
   of `mcp__<server>__<tool>` — the prefix didn't strip and the registry
   lookup fell through to the `mcp__<mcpServerName>__<rawName>` fallback.

   **The one exception is an engine whose names are lossy.** Pi turns every
   character outside `[A-Za-z0-9_]` into `_` and hash-suffixes collisions
   (`mcp__clopen_mcp__actions`, `mcp__my_server__get_page`), so no prefix
   list can recover an external namespace or a hyphenated tool name. Pi
   keeps the original on the tool's `label` (`<server>/<tool>`), so
   `pi/mcp.ts::resolvePiToolName` reads that back and still hands the bare
   internal tool name to `resolveOpenCodeToolName()`. Map through whatever
   the SDK preserves; never parse a sanitized name.

3. If your engine has **no callback hook** for AskUserQuestion (Codex's
   SDK is the canonical example), AskUserQuestion stays unsupported for
   that engine until the upstream SDK exposes a native primitive. The
   previous engine-agnostic MCP fallback (`ask-user-question` tool +
   stream-keyed pending registry) was removed once the carrying cost —
   AsyncLocalStorage plumbing, dual resolve paths in
   `backend/ws/chat/stream.ts`, manual cancel-aborts — outweighed the
   benefit. Wire the engine's native hook to `resolveUserAnswer` when it
   ships; do not reintroduce a parallel MCP path.

4. Auto-approval of MCP tool calls is **per-engine**, not centralised.
   Each SDK exposes its own approval surface and they are not
   interchangeable:
   - Claude Code: `canUseTool` returns `{ behavior: 'allow' }` for all
     non-AskUserQuestion tools (already handled by the adapter).
   - OpenCode: replies `'once'` to `permission.asked` events at runtime
     (`host.permission.reply`); a tool the policy blocks is denied up front
     in the session's permission rules instead.
   - Codex: enumerates every enabled tool with `approval_mode: 'approve'`
     in the per-server config — `codex exec` is non-interactive and has
     no runtime approval channel, so the decision must be baked in
     up-front.
   - Copilot: `permissions: { onRequest: approveAll }` covers MCP tools
     too — no per-tool enumeration needed.

   Wire whichever path exists; do not assume Codex-style enumeration is
   required when a runtime hook is available, and do not assume runtime
   approval works when only static config is offered.

What you must NOT do:
- ❌ A second HTTP listener (e.g. "MCP HTTP bridge for Codex"). Reuse `/mcp`.
- ❌ Per-engine MCP servers in `backend/mcp/servers/` (e.g. one folder
  per engine). All MCP servers are engine-agnostic and registered via
  `defineServer()` once.
- ❌ Per-stream bearer tokens or unique URLs. Authorization piggy-backs
  on `projectContextService` exactly like the Claude in-process path.
- ❌ A new namespace key in `getXxxMcpConfig()` (e.g. `'copilot-mcp'`).
  Always use `'clopen-mcp'` — `resolveOpenCodeToolName()` keys off it.
- ❌ A local type alias when the SDK exports the type (OpenCode,
  Copilot). Import `McpRemoteConfig` / `MCPHTTPServerConfig` directly.

### 10.13 Auth-blob swap into a shared CLI dotfile (vs. **per-account** isolated dirs)

> **Scope:** this section is about multiple accounts *within* Clopen. The
> orthogonal question — keeping Clopen's whole footprint out of the user's
> global `~/.codex` / `~/.copilot` — is **§10.19**, and there the answer is
> the opposite: we DO override the home env var, but with **one dir per
> engine shared by all accounts**, not one per account.

When a CLI hard-codes its credential location (Codex reads
`<CODEX_HOME>/auth.json`; Gemini CLI reads `~/.gemini/oauth_creds.json`;
etc.), the naïve approach is to give **each Clopen account** its own
isolated home directory and override the CLI's home env var
(`CODEX_HOME=/foo/account-1/`, `/foo/account-2/`, …). **Don't.** A
*per-account* split has bitten us:

- Session/thread state lives in the same dir tree (`<CODEX_HOME>/sessions/`,
  `<CODEX_HOME>/projects/`), so a per-account split fragments session
  memory and breaks fork-by-copy across accounts.
- Token refresh happens in-place in the dotfile — refreshes performed
  under account A's dir don't reach account B.

Instead, all Clopen accounts for an engine share the **single** isolated
home from §10.19, and multi-account is handled by swapping the one dotfile
inside it to/from the DB:

| Step | Behavior |
|---|---|
| **Login** | Spawn the CLI's login command (`codex login`, etc.) — run with the isolated home env var set (e.g. `CODEX_HOME`) so it writes the dotfile inside `{clopenDir}/engine/{engine}/user/`, not `~`. On success, **read the dotfile content** and persist it to `engine_accounts.credential` as a JSON wrapper, e.g. `{ kind: 'chatgpt', authJson: '<file content>' }`. |
| **Switch account** | `accounts-switch` handler reads the chosen account's `credential`, parses the wrapper, writes `authJson` **back to the shared dotfile** with an atomic replace (`write to .tmp` + `rename`). |
| **Stream-start** | Adapter ensures the dotfile reflects the right blob (re-write if drift detected; cheap idempotent op). |
| **Stream-end** | Read the dotfile back and snapshot it into the active account's `credential` so any token refresh the CLI performed during the turn survives across switches. |

Trade-off: only **one** Codex/CLI account is "active" on disk at a
time. Concurrent streams from two different accounts will race; UI must
surface only one active account per engine and document the limitation.
For Clopen, that matches existing UI assumptions. If a future engine
genuinely needs concurrent multi-account streams, escalate the trade-off
explicitly — do **not** silently switch to per-account home dirs.

Concurrency caveat: if the login command itself writes to the shared
dotfile (Codex's `codex login` does), serialize the login flows with a
backend-wide mutex so two simultaneous "Add Account" attempts can't
clobber each other.

### 10.14 Long-lived server engines need a "Restart Server" UX

If your engine boots a process or constructs an SDK client that **caches
credentials** beyond a single stream (OpenCode 1's `opencode serve`
subprocess, Copilot's `CopilotClient` constructor), then add / remove /
switch account does NOT take effect until that cached state is rebuilt.
The fix is the **Restart-Server pattern** documented in §4.2:

1. Add a `*-server-restart` WS event with the standard contract: check
   active streams, return `{ needsConfirmation, activeChats }` when not
   forced; on `force === true`, cancel streams + dispose engine + drop
   any cached subprocess/client; the next `streamQuery` lazy-inits fresh.
2. Surface a **"Restart Server"** button in **two** UI places:
   - **Settings → Agents** — visible after add/remove/switch in the
     engines settings panel itself. Confirmation dialog for non-forced.
   - **Chat Input** — visible next to the model/account picker when the
     user has switched account mid-session. Uses `force: true` so the
     send-flow stays inline. See `EngineModelPicker.svelte::ocNeedsRestart`
     for the flag and `restartOCServer` for the handler.
3. After a successful restart, refresh the model catalog
   (`modelStore.refreshModels(engineType)`) since model availability can
   depend on credential state.

Engines that **do not** need this:

- Subprocess-per-turn engines (Claude Code's `query()`, Codex's
  `codex exec`) re-read credentials at every turn — there is nothing
  cached to invalidate.
- Engines using the auth-blob swap pattern (§10.13) — the swap happens
  inside `accounts-switch`, and the next turn's subprocess picks up the
  new dotfile without a restart event.

If you are tempted to add a `*-server-restart` event for an engine that
spawns a fresh subprocess per turn, you almost certainly want the
auth-blob swap (§10.13) instead — adding the restart event ships dead
code and confuses the UX (button that does nothing observable).

### 10.15 Parent-tool activity (`Task` / `Agent` / `Workflow`) — route before render

Every engine SDK we support exposes a "dispatch sub-agent" tool. Each
SDK names it differently (Claude → `Task`, OpenCode → `task`, Copilot →
`task`) and emits the sub-agent's tool calls / messages on the **same
event stream** as the main turn. Without explicit routing those nested
messages render as orphan top-level rows in the UI, and the dispatch
tool itself appears as `Unknown:task`. There are three independent
fixes — miss any one and the symptom shows up in the UI.

**1. Canonicalise the dispatch tool name to `Agent`.** Every adapter
must map its native name into the unified `Agent` block so the frontend
tool renderer (`handleAgentTool`) and `subAgentMap` lookups work:

```ts
// claude/message-converter.ts
const name = block.name === 'Task' ? 'Agent' : block.name;

// opencode + copilot tool-name maps
'task': 'Agent',
```

Then normalise the SDK's raw input fields into `AgentInput { prompt,
description, subagentType }` (see §10.1). Field names vary —
`prompt`/`task`/`instruction`, `agent_type`/`subagent_type`/`agent` —
so the normaliser must accept them all and default `subagentType` to
`'general-purpose'`.

**2. Stamp `parent.toolUseId` on every sub-agent message.** The
frontend grouper (`message-grouper.ts`) routes messages with
`parent.toolUseId !== null` into `subAgentMap[parentToolId]` and
attaches them as `subActivities` on the parent `Agent` tool block.
Top-level messages must keep `parent.toolUseId = null` (see §10.5);
sub-agent messages must carry the **parent dispatch tool's** call id.
Each SDK exposes that linkage differently:

| Engine   | How the parent id is discovered                                  |
|----------|------------------------------------------------------------------|
| Claude   | `msg.parent_tool_use_id` is on every nested SDK message          |
| OpenCode | The `subagent` call names its child session in `session.tool.progress` (`metadata.sessionID`); `turn.ts` maps child session → call id and stamps every child event with it. Child call ids are namespaced `<childSession>:<callId>` — providers number calls per response, so a child's `call_1` collides with its parent's |
| Copilot  | `subagent.started` event carries `data.toolCallId` (parent) and `agentId` (child instance). The converter records `agentParentMap[agentId] = data.toolCallId` and `resolveParentToolUseId(event, state)` resolves later events: `data.parentToolCallId` first (deprecated direct hint), else map lookup by `agentId` |

The converter functions for assistant messages, reasoning messages and
`tool.execution_complete` then accept an optional `parentToolUseId` and
stamp it onto `parent: { ..., toolUseId: parentToolUseId ?? null }`.
On `subagent.completed` / `subagent.failed`, delete the map entry so
the next sub-agent dispatch re-registers cleanly.

**3. Suppress the SDK's sub-agent streaming deltas.** Some SDKs
double-emit sub-agent activity: once as live text/reasoning deltas
inside the main stream, and again as final non-streaming
`assistant.message` / `assistant.reasoning` / `tool.execution_complete`
events scoped to the sub-agent. The deltas have no clean parent
linkage and would leak into the main chat bubble. The fix is to disable
streaming for sub-agents at the SDK config level so only the final
bundled events arrive — those carry `agentId` and route correctly via
step 2 above:

```ts
// copilot/stream.ts — baseConfig
includeSubAgentStreamingEvents: false,
```

If your SDK has no equivalent flag, the fallback is client-side: in the
event switch, `if (parentToolUseId) break` for any
`assistant.turn_start` / text-delta / reasoning-delta lifecycle event,
since those lifecycles belong to the sub-agent and would corrupt the
main turn's stream state.

**Cross-engine consistency.** Once all three fixes are in place, the
frontend treats the three engines identically: the `Agent` block in the
main timeline carries `subActivities`, no orphan top-level messages
appear, and the dispatch tool's name renders as `Agent`. If only step 1
ships, sub-agent tool calls float to the top of the chat. If only step
2 ships, the dispatch tool still says `Unknown:task`. If only step 3 is
missed (in an SDK that does double-emit), sub-agent text appears in
both places.

**Session-less SDKs with no native sub-agent primitive (Pi, Cline) —
synthesize the `Agent` tool yourself.** The above assumes the SDK *has* a
`Task`/`Agent` tool that emits nested messages. A bare run loop
(`@cline/sdk`'s `Agent`, Pi's `AgentSession`) has none — the "Available
Subagents" preamble is then informational only and the model has nothing
to call (the exact symptom reported on Cline: *"it never uses subagents"*).
Expose a synthetic `Agent` tool (`createTool`) whose description lists the
enabled subagents; its `execute` spawns a **fresh, bounded sub-agent** with
the chosen subagent's system prompt + the permission-filtered builtins
**ONLY** (no AskUserQuestion, no MCP, no nested `Agent` — delegation must
not recurse), runs the delegated prompt to completion, and returns the
sub-agent's `outputText` as the tool result. Three things to get right —
each was a separate round-trip during Cline bring-up:

1. **Actually register the tool.** When subagents are enabled, push the
   `Agent` tool into the tools list **and** set
   `toolPolicies.Agent = { autoApprove: true }` (+ include it in the
   `system_init` tool list). Missing this = the model can't delegate
   because the tool isn't there. Skip the whole block when no subagents
   are enabled — there's nothing to dispatch to.

2. **Route sub-activities via a late-bound queue handle.** The dispatch
   `run()` is constructed *before* the stream's `EventQueue` exists, so
   hold a `{ queue: null }` box and set `.queue` right after the queue is
   created. Inside `run()`, subscribe to the sub-agent, convert its
   events with the same message-converter, stamp
   `parent.toolUseId = context.toolCallId` (the parent `Agent` block's id)
   on each message, and push into that queue. The frontend folds them under
   the `Agent` block as `subActivities` (step 2 above). Miss this and
   `subActivities` stays empty even though the delegation ran.

3. **Sub-activities are a tool trail — push tool_use only.**
   `processSubAgentMessages` renders both `tool_use` **and** `text`
   activities, but the convention (Claude/Pi) is tool-only: the sub-agent's
   prose is already the `Agent` tool's *result* (`outputText`). Push only
   assistant messages that contain a `tool_use` block, plus their
   `tool_result` user messages; drop text-only assistants, reasoning, and
   every transient event. Miss this and the sub-agent's narration leaks in
   as `text` sub-activities (the second Cline round-trip).

Because the sub-agent is a **separate instance**, its internal steps never
enter the main agent's transcript — the parent only ever sees the `Agent`
call + its returned text. So sub-agent work can't contaminate the parent
conversation, nor a later checkpoint fork of it (§10.10). See
`cline/agent-tool.ts` + the dispatch block in `cline/stream.ts` (and the
Pi equivalents) for the reference implementation.

**File-backed background tools (`Workflow`) need a push bridge, not a timer.**
Claude's `Workflow` differs from `Task`: the SDK stream contains the Workflow
tool call and launch result, but child agents append their conversations to
`agent-*.jsonl` files under the reported transcript directory. Waiting for the
next SDK heartbeat batches unrelated records together; polling every N
milliseconds merely hides that defect and adds guessed latency.

The reference implementation is
`claude/workflow-transcript.ts` + the merge queue in `claude/stream.ts`:

1. Observe the complete `Workflow` tool call and launch result, then register
   the transcript directory against that exact tool call id.
2. Watch the transcript and run-status directories with filesystem change
   events. A file create/append wakes the producer immediately.
3. Read only complete newline-delimited records after each file's saved byte
   offset. Coalesced filesystem notifications are harmless because the file,
   not the notification count, is the source of truth.
4. Convert visible child messages and stamp the Workflow id onto
   `parent.toolUseId` before pushing them into the merged `EventQueue`.
5. Preserve each transcript record's timestamp. Assigning `new Date()` while
   draining makes a batch look simultaneous and destroys useful ordering.
6. Continue watching after the main SDK iterator ends. The background process
   can still be writing; close only after the run status is terminal, perform
   a final drain, and dispose every watcher in `finally`.

Do not display a Workflow as *running* from a partial `tool_use` start event.
At that point its JSON input/script is incomplete and execution has not begun.
The valid empty-`subActivities` state starts when the complete parent tool call
is emitted; subsequent filesystem events populate it.

**Frontend invariant: a child may never claim a root placeholder.**
`chat.service.ts::handleMessageEvent` replaces a transient text placeholder
only for assistant messages whose `parent.toolUseId` is null. A child assistant
must be pushed intact so `message-grouper.ts` folds it into the parent's
`subActivities` in the same reactive pass. If the handler replaces a root
placeholder indiscriminately, every nested tool flashes at root and then
appears to move under its parent even though the database relation was correct
from the beginning.

Regression checks for any new parent tool should prove all of the following:

- the parent is emitted before children and initially accepts an empty activity list;
- every child has the correct parent id on its first emitted shape;
- source notifications wake the side-channel producer without a timer;
- repeated/coalesced notifications do not duplicate records;
- SDK completion does not truncate a still-running background producer;
- no parent-tagged assistant replaces a root streaming placeholder.

### 10.16 `generateStructured` — schema strictness & part-extraction fallback

`generateStructured` powers three one-shot JSON callers: the AI
commit-message generator, the branch-name generator, and artifact
authoring (Skills/Commands/Subagents/Instructions from a purpose). Each
adapter satisfies the same `StructuredGenerationOptions → Promise<T>`
contract, but the SDKs split sharply on whether they accept a schema
natively:

| Engine       | Strategy        | Mechanism                                                    |
|--------------|-----------------|--------------------------------------------------------------|
| Claude       | Native          | `outputFormat: { type: 'json_schema', schema }` on `query()` |
| Codex        | Native (strict) | `Thread.run(prompt, { outputSchema })` → `Turn.finalResponse`|
| OpenCode     | Prompt          | throwaway session + `sessions.generate({ prompt })` (no tools, nothing kept), session removed after |
| Copilot      | Prompt          | `createSession({ availableTools: [], streaming: false })` + `sendAndWait` |
| Qwen         | Prompt          | `query({ coreTools: [], maxSessionTurns: 1 })`, read `SDKResultMessageSuccess.result` |
| Pi           | Prompt          | tool-less in-memory `createAgentSession`, parse final assistant text |
| Cline        | Prompt          | tool-less `Agent`, parse final assistant text                |
| Grok Build   | Native + Prompt | `Agent.send(buildJsonPrompt(...), { outputSchema })` → `RunResult.structuredOutput`; only Claude/GPT/Grok models take `outputSchema`, so a rejected run re-sends prompt-only and parses `run.wait().result` (local agents always carry the built-in tools) |

**Test on a prompt-engineered engine.** Three of the four bugs in this
section only reproduce off the native path. Claude Code is the worst
possible smoke test for `generateStructured`.

**Two cross-cutting gotchas you will hit.**

**1. OpenAI strict mode demands a fully-closed schema.** Codex (via the
Responses API) rejects any object that omits `additionalProperties:
false` (`invalid_request_error / invalid_json_schema`) and requires
every property to appear in `required`. Optional fields must be
expressed as nullable type unions, not absent from `required`:

```ts
// backend/ws/git/commit-message.ts — shape that satisfies Codex.
{
  type: 'object',
  additionalProperties: false,
  required: ['type', 'scope', 'subject', 'body'],
  properties: {
    type:    { type: 'string', enum: [...] },
    scope:   { type: ['string', 'null'] },   // was just 'string'
    subject: { type: 'string' },
    body:    { type: ['string', 'null'] },
  },
}
```

This is the **lowest common denominator** — Claude, OpenCode, Copilot,
and Qwen all accept the same shape, so authoring all
`generateStructured` schemas to Codex's rules keeps the call site
engine-agnostic. Don't lift constraints into the adapter; lift the
schema in the caller.

The consumer of the parsed JSON must then handle `null` for any field
that used to be "absent" — the existing falsy guards in
`commit-message.ts` (`result.scope ? …`, `result.body ? …`) already do
that. The corresponding TS type in `shared/types/git.ts` mirrors this
(`scope: string | null`).

**2. Prompt-engineered engines can return empty `text` parts.** OpenCode
in particular emits `reasoning` parts in addition to `text` parts, and
on some thinking-heavy models the JSON answer lands in the reasoning
stream while `text` is empty. The early implementation that filtered
only `p.type === 'text'` raised "OpenCode returned no text content" in
that case.

Two defences, both in `backend/engine/structured-helpers.ts` and the
OpenCode adapter:

- **Fall back across part types.** `text` first, then `reasoning`.
  Filter out `ignored`/`synthetic` parts so the SDK's own scratch text
  doesn't leak into the JSON parser. Log the part-type breakdown in the
  error message so the next failure is diagnosable.
- **Extract JSON tolerantly.** `extractJson()` tries, in order: every
  ` ```json ` fenced block, every top-level balanced `{ … }`, a greedy
  first-brace-to-last-brace slice, then the raw trimmed text — parsing
  each one twice, the second time with control characters inside string
  literals escaped. Models routinely ignore the "no markdown fences"
  instruction; the parser should not.

  Two failure modes justify the balanced scan and the repair pass, and
  both are covered by `structured-helpers.test.ts`:

  - **Trailing commentary.** A model that emits the object and then adds
    "Let me know if you want changes!" produces JSC's
    `Unable to parse JSON string` (its message for *valid JSON followed
    by anything*), and the old first-`{`-to-last-`}` slice broke too
    whenever that commentary contained a brace. Brace counting must be
    string-aware or a `}` inside a value closes the object early.
  - **Raw newlines in string values.** JSON forbids a literal newline
    inside a string, but any field holding Markdown (an artifact body, a
    commit body) attracts them — which is why artifact generation broke
    on models that git commit generation, with its short single-line
    fields, never tripped.

  A truncated response still throws rather than half-parsing: a draft
  missing half its body is worse than a clear failure. The error preview
  shows both ends of the text so truncation and trailing prose are
  distinguishable from the log alone.

The native engines (Claude, Codex) skip these — Claude exposes
`structured_output` on the `result` message and Codex's
`Turn.finalResponse` is already the JSON string. They only fall through
to `extractJson` defensively against the (rare) `finalResponse` arriving
fenced.

**Cancellation.** Every adapter accepts `options.abortController` and
hands its `signal` to whatever the SDK exposes (Codex
`TurnOptions.signal`, Claude `Options.abortController`, OpenCode `generate`
request `{ signal }`, Copilot `session.abort()`, Qwen `QueryOptions.abortController`).
The contract is the same as `streamQuery`: aborting cancels the in-flight
request, not just the await.

**3. Never trust a caller-supplied `providerSlug`.** The adapters split
again on whether they read it at all: Claude, Codex, Qwen, Copilot, and
Grok Build key off `modelId` alone, while OpenCode passes it as
`model.providerID` and Pi/Cline resolve their account by it. A client
that persists engine/provider/model as separate fields and updates only
some of them therefore fails on exactly three engines and silently
"works" on the other five — which is how a `commitGenerator.provider`
stuck at its `'anthropic'` seed surfaced as `OpenCode returned empty
response` while Claude Code was fine.

The engine catalog is the only source of truth for which provider (and
account) a model belongs to, so every `generateStructured` call site
routes through `resolveGenerationTarget(engine, modelId, providerHint)`
in `backend/engine/resolve-model.ts` first. It reads the registry
(filled by `models:list`, fetching the catalog only on a miss), returns
the catalog's provider, and throws a "pick it again in Settings →
Models" error when the model belongs to no provider the engine offers.
It also forwards the model's `accountId` when the catalog carries a real
one — today every adapter reports `account.id: 0` (account is a separate
per-chat dimension, and these routes have no account picker), so engines
keep falling back to their active account. New engines are covered
without touching a call site; do not reintroduce `providerSlug:
data.providerSlug`.

**Engine-not-implemented errors.** `backend/ws/git/commit-message.ts`
guards on `engine.generateStructured` — if you add an engine that can't
implement structured output, leave the property `undefined` and the WS
route will surface `Engine "<name>" does not support structured
generation` cleanly.

### 10.17 OpenCode 2 — one in-process host, config by file, sessions by permission rules

OpenCode 2 (`@opencode/sdk`, from 2.5.1) is not a new version of the OpenCode
1 client: it is a different product. The SDK assembles the whole OpenCode
server **inside Clopen** and serves its API in memory — no `opencode serve`, no
port, no child process — through the same client surface as `@opencode/client`
(`/api/*` contract, `session.text.*` / `session.tool.*` / `session.execution.*`
events, forms for questions, `permissions[]` rules). OpenCode 1's v1 API is not
served at all. The adapter was rewritten for it (Dec 2026); what follows was
verified against the 2.5.1 host with a local OpenAI-compatible mock and a copy
of the OpenCode 1 data of a working install. A real provider was not exercised
end to end (the free models' quota was exhausted at the time).

**One host, config by file.** OpenCode 2 re-reads its global `opencode.json`
the moment it changes (`config.updated` per booted location, ~0.1 s later) —
providers, MCP servers and agents included. That replaced the whole OpenCode 1
server pool (config-signature keys, scope data dirs, draining, holder
reconciliation, orphan sweeps). `config.ts` builds the file from the database;
`host.ts` writes it only when the bytes differ and then waits until every
booted location has reloaded it — `config.updated`, then the catalog rebuilt
(`model.updated`, with a short grace for changes that do not touch it). Writes
are serialized and a caller waits for the previous write's reload even when
its own content is unchanged: the model list the client refetches on
`engine:config-changed` once came back without a provider just added, because
it was read in the ~0.1–1 s before OpenCode had reloaded the file the
hot-reload had just written. The file carries provider keys: mode `0600`.

**Per-Profile scoping moved from processes to permission rules.** The file
carries the union — every installed connector, every subagent, every served
project's repository extras — and each session is narrowed at create (and on
every resume, via `sessions.update`) by `permissions` rules. A denied tool is
withheld from the model entirely. Verified: `{ action: 'shell', resource: '*',
effect: 'deny' }` removes `shell`; **actions take wildcards**
(`{ action: 'demo_*' }` removes every tool of MCP server `demo`), which is how
an excluded external connector goes whole. A `subagent` rule with an agent name
as `resource` blocks the call but the agent stays listed in the tool
description.

**Code Mode must be off.** By default OpenCode 2 exposes MCP tools only inside
its Code Mode `execute` tool (the model writes `await tools.<server>.<tool>()`),
which would turn every Clopen MCP call into an opaque script. Each MCP entry is
written with `codemode: false` (tools then surface directly as
`<server>_<tool>`, the OpenCode 1 naming, so `resolveOpenCodeToolName` still
works), and `execute` is denied in the config's `permissions`. With `execute`
denied its namespaces become direct tools — `classify`, `generate_image`,
`opencode_session_*`, `opencode_worktree_*`, … — and those that act on OpenCode
state behind Clopen's back are denied too (`WITHHELD_TOOLS`). `automations:
false`, `share: 'disabled'`, `update: 'disable'`. TodoWrite is off by default in
2.x and is turned back on with `experimental.todo`.

**Isolation has two halves.**

- *OpenCode's own files.* It resolves its XDG dirs once, when its modules are
  evaluated (`@opencode/util/global-roots`). `host.ts` points them at Clopen's
  engine dir for the length of the SDK import and restores them right after —
  anything reading the environment during that one import sees them. `config.
  directory` is also passed explicitly; `database.path` must be (the SDK
  defaults to `:memory:`).
- *What the agent runs.* A shell command gets the session's environment
  (`sessions.environment`) or, when it has none (a subagent's child session),
  **this process's own** — Clopen's server variables included. The Clopen plugin
  registers `shell` `create.before` and rebuilds the env from
  `getCleanSpawnEnv()`, keeping only entries that differ from Clopen's own (the
  turn's `GIT_CONFIG_*`, the terminal markers). Verified: a variable set in
  Clopen's environment no longer reaches the command.

**OpenCode's own skill discovery is off.** It lists, in the system prompt,
its built-ins and every `skills` folder under the user's `~/.agents`/`~/.claude`
and the repository's `.agents`/`.claude`/`.opencode` — so a skill switched off
in Library → Skills was still offered (found in real use: the model listed
`publish-project-preview` after it had been disabled). Clopen delivers skills
itself, in the prompt, per Profile and per the Skills settings, with repository
folders through the project bridge. A plugin `skill.transform` does NOT remove
them: the `~/.agents`/`~/.claude` skills are added by OpenCode's own
compatibility plugin after Clopen's runs (verified: the transform left an empty
list, the prompt still listed both). What the prompt's list is filtered by is
the `skill.use` policy, so the config carries `policies: [{ action: 'skill.use',
resource: '*', effect: 'deny' }]` and withholds the `skill` tool.
`config.claude: false` and `instructions.claude: false` keep `~/.claude` out of
config and instructions.

**The catalog loads asynchronously.** `model.list` for a freshly booted location
returns `[]` for about a second, then `model.updated` / `models-dev.refreshed`
fire. `fetchOpenCodeModels` waits for those (bounded) and throws a clear error if
the list is still empty — never a stand-in list. OpenCode 2 refreshes
models.dev on its own; OpenCode 1 computed the catalog once per server start,
which is why a long-lived server kept offering free models that had been
retired, every one of them then failing as "model not available".

**Events.** One shared stream for the whole host; every subscriber gets a
`server.connected` greeting first (also a second subscriber on an already
connected stream), so `openEventStream` reads up to it before the caller acts.
`ended` events arrive late — a text block's `session.text.ended` can follow the
tool call after it — so `turn.ts` flushes from deltas at boundaries.
**Subagents run in the background:** the `subagent` tool returns at once ("the
subagent is working in the background"), the parent's execution can succeed,
and when the child goes idle OpenCode wakes the parent with a synthetic
`<background-result>` and runs it again. The Agent block's result is held until
the child's job ends, and the turn ends only when the parent's execution ends
with no child pending.

**Questions are forms.** `question` raises `form.created` with
`metadata: { kind: 'question', tool: { id: <callId> } }` and one field per
question (`description` = question text, `title` = header); the answer goes back
through `sessions.form.reply({ answer: { q0: 'B' } })`.

**Steering is native.** A message sent mid-turn is `sessions.prompt({ delivery:
'steer' })`: delivered at the next step boundary, or it starts the session again
when it already went idle. `session.inbox.delivered` is when it was taken in.

**Structured generation** uses a throwaway session and `sessions.generate` (one
model call, no tools, nothing stored), then removes the session.
`experimental.generate.text` cannot be used: it takes no location and resolves
models where none are loaded.

**Credentials.** OpenCode 1 got provider keys as env vars. In process that would
hand them to every engine and terminal Clopen starts, so they go into the file as
provider `options` (`apiKey`, or the provider setting a multi-secret env var
stands for — `SETTING_FOR_ENV`). The single-key path is verified; the
multi-secret mapping (Bedrock, Vertex, Azure, Cloudflare) is best-effort.

**OpenCode 1 data.** OpenCode 2 migrates a v1 `opencode.db` in place on first
open, ids preserved (224 real sessions in ~5 s; forking one afterwards carries
its history). `legacy.ts` moves the default scope's database into place before
the host first opens it, merges the other scopes' sessions into it, and sets the
pool aside as `legacy-v1/`.

**Every bump** must still diff the client's event union and re-run the probes
above: the type union is the contract here (unlike OpenCode 1, whose events
came from the binary), but blocking events (`permission.asked`, `form.created`)
and background semantics only show at runtime.

---

### 10.18 External (registry) MCP servers — proxied through the bridge

§10.12 covers the **internal** `clopen-mcp` bridge. **External** servers (the
ones users install from the registry, stored in `mcp_servers`) used to be
connected **directly** by each engine — a third-party URL or stdio command.
That is no longer true: **external servers are now proxied** through a
per-server endpoint `GET/POST/DELETE /mcp/ext/<slug>` on the same
Streamable-HTTP bridge (`backend/mcp/external/proxy.ts`, mounted in
`backend/index.ts`). Clopen connects to the upstream as an MCP **client** and
re-exposes its tools; the engine only ever talks to Clopen over loopback.

> **Why proxy instead of direct?** Engines connect with the MCP SDK's
> `Client.listTools()`, which eagerly compiles an Ajv validator for every
> tool's `outputSchema`. A single unresolvable `$ref` (Stitch ships
> `#/$defs/ScreenInstance`) makes it throw, the engine CLIs' `discoverTools`
> swallow the error, and the server advertises **zero** tools while still
> reporting "connected". That hid every remote server's tools on Qwen and every
> external server on Copilot. The proxy reads `tools/list` with a **raw**
> request (no Ajv), **drops `outputSchema`**, and repairs dangling `$ref`s in
> `inputSchema` — so one bad schema can't take down a whole server.

What this means for a new adapter:

1. **Your `getXxxExternalMcpConfig()` is a one-liner per server.** Emit a
   Streamable-HTTP remote pointing at `http://localhost:<port>/mcp/ext/<slug>`
   plus the **service-token** header (`getMcpServiceToken()`), in your SDK's
   shape. No stdio branch, no `oauth` flags, no third-party header forwarding —
   the proxy injects the upstream credential itself. Every existing builder is
   now identical bar the SDK field names
   (`getClaude/OpenCode/Codex/Copilot/GrokBuild/Pi/QwenExternalMcpConfig`);
   mirror that.

2. **Use the engine's real URL/header field** — same per-SDK caveats as the
   internal bridge (§10.12), because the shape is identical:
   - OpenCode: `url` (`type:'remote'`); Claude/Copilot: `url` (`type:'http'`).
   - Qwen: `httpUrl`.
   - **Codex: `http_headers`** (a TOML table) — **not** `bearer_token`, which is
     rejected for `streamable_http` and aborts the run.
   - Copilot: set `tools: ['*']` so the CLI exposes the proxy's tools (its
     "undefined = all" default is not honoured for dynamically discovered
     servers).
   - Pi: `exposure: 'direct'` (its default, `codemode`, hides the tools
     behind a scripting tool) and `timeout` in **seconds**.

> **Two token systems — don't conflate them.** The bridge (internal AND
> external endpoints) is authed by a process-scoped, in-memory **service token**
> sent only over loopback (`backend/mcp/internal/service-token.ts`). The
> **third-party credential** (OAuth token / API key, persisted in
> `mcp_servers.oauth` / `mcp_servers.headers`) is used by the **proxy**, on the
> upstream hop — never by the engine. `resolveServerRow()` injects
> `Authorization: Bearer <token>` for the proxy client; `stream-manager` calls
> `refreshExpiringExternalOAuth()` before the stream so that token is fresh.

Connection health is surfaced engine-agnostically by `mcp:status`
(`backend/mcp/external/probe.ts`) — `ok / needs_auth (OAuth) / needs_config
(missing API key) / unreachable / error`. A new adapter needs no work here.

What you must NOT do:
- ❌ Point an engine straight at a third-party MCP URL/command — route it
  through `/mcp/ext/<slug>` so schemas are sanitised and auth is centralized.
- ❌ Forward `mcp_servers.headers` (third-party creds) from a per-engine
  builder — that's the proxy's job; the builder only carries the service token.
- ❌ Use `bearer_token` for Codex remote MCP — use `http_headers`.
- ❌ Add a per-engine OAuth flow or token store — Clopen centralizes it.

---

### 10.19 Per-engine config-dir isolation (`{clopenDir}/engine/{engine}/user/`)

Every engine's CLI/SDK writes runtime state (credentials, session/rollout
files, logs, caches) to a home dir. Left at the default, that dir is the
user's **global** one — `~/.codex`, `~/.copilot`, `~/.config/opencode` +
`~/.local/share/opencode`, `~/.qwen` — so Clopen's activity gets mixed in
with the user's own standalone CLI usage. We isolate each engine to
`{clopenDir}/engine/{engine}/user/` (where `clopenDir` is `~/.clopen`, or
`~/.clopen-dev` in development) via that engine's home env var. The
`engine/` parent groups all AI-engine state in one place, separate from
Clopen's other data dirs (`{clopenDir}/snapshots/`, the DB, …). The helper
is `getEngineUserConfigDir(engine)` in `backend/utils/paths.ts` — one
source of truth; do not hand-join the path.

| Engine | Lever | Where set |
|---|---|---|
| Claude | `CLAUDE_CONFIG_DIR` | `claude/environment.ts` (`getClaudeUserConfigDir()` → helper) |
| Codex | `CODEX_HOME` | `codex/credential.ts` (`CODEX_HOME` const) **+** the SDK's `env` in `codex/stream.ts` **+** the `codex login` PTY env in `ws/engine/codex/accounts.ts` |
| Copilot | `baseDirectory` (SDK sets `COPILOT_HOME`) | `copilot/stream.ts` `new CopilotClient({ baseDirectory })` |
| Qwen | `QWEN_RUNTIME_DIR` | `qwen/environment.ts` **+** `getQwenRuntimeDir()` in `qwen/session-store.ts` |
| OpenCode | `XDG_DATA_HOME` / `XDG_CONFIG_HOME` / `XDG_STATE_HOME` / `XDG_CACHE_HOME` (while its SDK loads) + `config.directory`, `database.path` | `opencode/host.ts` `importIsolated` / `createHost` |

Sharp edges, each of which silently defeats isolation if missed:

- **Codex SDK drops `process.env` when you pass `env`.** `@openai/codex-sdk`
  docs: *"When provided, the SDK will not inherit variables from
  `process.env`."* So you must pass the **full** `getCleanSpawnEnv()` and
  layer `CODEX_HOME` on top — passing `{ CODEX_HOME }` alone strips `PATH`,
  `HOME`, etc. and the subprocess fails to launch.
- **Set `CODEX_HOME` in every spawn site, not just the SDK.** `codex login`
  runs in a separate PTY (`ws/engine/codex/accounts.ts`); without
  `CODEX_HOME` there, the OAuth `auth.json` lands in `~/.codex` while the
  stream reads the isolated dir → "logged in but not authenticated".
- **Keep the session-store base in lockstep with the env var.** Codex's
  `session-fork.ts` reads `getCodexHomeDir()` and Qwen's `session-store.ts` reads
  `getQwenRuntimeDir()` — both resolve to the same isolated base the env
  var sets. If they drift, `sessionStateExists()` returns false and
  multi-branch checkpoints break (see §10.10).
- **Qwen isolation is partial — and that's accepted.** `QWEN_RUNTIME_DIR`
  relocates runtime output (chats/sessions, history, logs, tmp) but the
  CLI's global `settings.json` / OAuth creds still resolve to `~/.qwen`
  (`Storage.getGlobalQwenDir()`, no env override). Harmless here: Clopen
  uses paste-token auth, so those files are never written by our path.
- **OpenCode honors all four XDG bases and appends `/opencode` to each.**
  Its config lands at `{clopenDir}/engine/opencode/user/opencode/…` (the extra
  `opencode/` segment is the XDG app-name namespace — unavoidable). OpenCode 2
  runs in process and reads XDG once, when its modules load, so the variables
  are set only for that import (§10.17); its data, cache and state go to
  `…/opencode/user/v2/`. Credentials + MCP config live in the generated
  `opencode.json`, so no auth file is carried over.
- **(OpenCode 1, historical) OpenCode reused a persisted server — guard reuse on the data dir.**
  `opencode/server.ts` caches the live server's URL in the `settings` table
  (`opencode.server.url`) and reuses it across reconnects/restarts. A reused
  server keeps the env (and thus the data dir) it was **spawned** with, so a
  server left over from before isolation — or from a different isolation path
  — would silently keep writing to the old location even though the env is
  now correct. The fix: persist the spawned data dir as
  `opencode.server.datadir` and **refuse to reuse** when it ≠ the current
  `getEngineUserConfigDir('opencode')`; respawn instead. This was the actual
  bug behind "every engine isolated except OpenCode" — the binary respected
  XDG fine; a stale reused server was the culprit. Symptom to watch for: data
  still landing in `~/.local/share/opencode` after the env looks right.

**This is orthogonal to multi-account (§10.13).** All of an engine's Clopen
accounts share this **one** isolated dir; multiple accounts inside it are
still the auth-blob swap, **not** a dir per account.

**Two different "migration" questions — keep them apart:**

- **From the user's *global* dir (`~/.codex`, …) → no migration.** Forward-only
  by design: conversations created before isolation keep their session/rollout
  files in the global dir and lose engine-side resume continuity after the
  switch (the message history in Clopen's own DB is unaffected and still
  renders). Credentials are safe — they live in `engine_accounts.credential`
  and re-materialize into the isolated dir on next use. A clean-cut switch was
  chosen over copying because the shared-SQLite engines (Copilot's
  `session-store.db`, OpenCode's monolithic `opencode.db`) interleave Clopen
  and standalone sessions in one file, with no safe per-session extraction.
- **Between Clopen's *own* isolated layouts → yes, migrated.** An earlier build
  used `{clopenDir}/{engine}/user/` (no `engine/` parent). Migration
  `043_relocate_engine_config_dirs.ts` moves any such dir to the current
  `{clopenDir}/engine/{engine}/user/`. This is always safe — it only ever
  touches a path Clopen created, never the user's global home — and idempotent
  (skips when the new dir already exists; non-fatal on error). It also clears
  the persisted `opencode.server.{url,datadir}` so a server cached against the
  pre-move dir is re-spawned into the relocated one.

---

### 10.20 In-process SDK with a delta-stream, wrapped tools & no metadata (Grok Build)

The `grok-build` adapter (`@cursor/sdk`) surfaced a whole class of gotchas that recur
for any SDK whose stream is **delta-based**, whose tools are **wrapped/renamed**,
and whose model catalog is **metadata-poor**. Every point below cost a round-trip
of "user reports wrong UI → capture the real runtime shape → fix". **The meta-lesson:
never guess an SDK's runtime shapes from its `.d.ts`; capture them live** (write a
throwaway script that runs a real agent and `JSON.stringify`s each event/arg/result),
using the **same model** the user runs — different models stream differently.

**A. `run.stream()` yields per-chunk DELTAS, not snapshots.** Grok Build emits a
separate `assistant`/`thinking` SDKMessage for *each* text chunk. Persisting each
as its own message produced 121 one-word rows for a "1+1=" reply and pushed the
user message off-screen. Fix: **accumulate** chunks into ONE `reasoning` + ONE
`assistant` message per block (buffers + flush at block-switch / tool-call /
turn-end), while emitting each chunk live as a transient `stream_event` delta.
Don't double-source: pick either `run.stream()` OR `onDelta`, not both, for the
same content. (§10.4 is the sibling "buffer for usage" lesson.)

**B. Tool arg field names are NOT what the `.d.ts` implies — and some payloads
live in the RESULT, not the args.** Grok Build `edit` args carry only `{path}`; the
before/after is in the result's `value.diffString` (parse the unified diff into
`oldString`/`newString`). `glob`→`{globPattern}`, `write`→`{fileText}` (not
`content`). Getting these wrong = empty tool inputs in the UI. **Capture real args
at runtime.** When the payload arrives only at completion, DEFER that tool's
`tool_use` emission to the terminal event (like `edit`, `create_plan`).

**C. MCP servers AND in-process custom tools may be delivered through ONE wrapper
tool.** Grok Build routes both through a tool literally named `mcp`, args
`{providerIdentifier, toolName, args}` (`clopen-mcp` for real MCP,
`custom-user-tools` for `local.customTools`). Unwrap it: `resolveOpenCodeToolName(toolName)`
→ `mcp__server__tool` (passthrough args) for real MCP, else `toCanonicalToolName(toolName)`
+ normalise for custom (e.g. AskUserQuestion). Without unwrap everything renders
as `Unknown:mcp`.

**D. Interactive tool (AskUserQuestion) args must come from the tool's `execute`,
not the stream.** The stream's `tool_call` args can arrive empty/partial for large
inputs (→ `questions:[]`). The custom-tool `execute` always receives complete
args, so emit the tool_use FROM `execute` (with the full questions) through a push
queue that merges with `run.stream()`, and have the converter SKIP the stream's
copy. `context.toolCallId` === the `tool_call` `call_id`, so `resolveUserAnswer`
still matches, and the `running` event fires while `execute` blocks (dialog shows
live, no deadlock). See §10.15 for the parent-routing half.

**E. Sub-agent activity may be nowhere in `run.stream()`.** Grok Build runs the
`task` sub-agent internally: its steps ride `onDelta` `tool-call-delta` events
whose `taskUpdate` field is the sub-agent's inner InteractionUpdate; the outer
`callId` === the `task` `call_id` === the Agent tool_use id. Stream each
`taskUpdate.type==='tool-call-completed'` as a child tool_use+tool_result
(`parent.toolUseId`), and keep the full transcript in the `task` RESULT
(`value.conversationSteps[]`) as a FALLBACK. `subagentType` can be an OBJECT
(`{kind,name}`) — extract the string, or the UI shows "Using [object Object] agent".
Make the synthesised Agent tool's `description` param **required** (Pi/Cline) so
the model fills it; and in `AgentTool.svelte`, hide the description line when empty.

**F. Some capabilities emit NO tool event at all.** Grok Build's web search / web
fetch run server-side — no `tool_call` in `run.stream()` or `onDelta`. They simply
cannot be rendered as tools. Enumerate the SDK's real tool-type set before
assuming a tool is "missing".

**G. Tool RESULT shapes vary and may hide huge binaries.** Grok Build wraps results as
`{status, value:{content:[{text:{text}}]}}` (top-level) or `{success:{content}}`
(sub-agent); images arrive as raw `Buffer` bytes. `extractResultText` must unwrap
`value`/`success`, handle the nested `{text:{text}}` shape, and map images to a
`[image]` placeholder (else you serialise a 500 KB PNG buffer into the row).

**H. Mutable arg references corrupt persisted snapshots.** Grok Build mutates some arg
objects in place across a tool's lifecycle (notably `update_todos` — statuses flip
to completed as work proceeds). Persisting a live reference makes a just-created
todo render as done. **`structuredClone` the args at emit time.** Also map the
SDK's status enum to the unified one (`inProgress`→`in_progress`, `cancelled`→
`completed`) — a value mismatch renders in-progress as pending.

**I. Usage that arrives once per turn needs backfill.** Grok Build (like Codex) emits
`usage` once after all messages, so assistant rows persist `usage:null`. Add the
engine to `stream-manager.ts::backfillUsageForStream`'s gate so the turn's
aggregate is written to every assistant row (survives refresh).

**J. Don't fabricate a context window.** If `models.list()` reports no max context
(`limit.input:0`), do NOT hard-code one. `getContextUsage` returns `unknown:true`
and `ContextIndicator.svelte` shows "?" + an explanation instead of a bogus 100%.

**K. A "plan" tool is a user-facing checkpoint, not internal plumbing.** Grok Build's
`create_plan` proposes a plan for the user to read, then ENDS the turn (approval
gate, like Claude's ExitPlanMode). Render its `plan` text as a normal assistant
markdown message, not a tool card; the user replies to continue.

**L. Runtime compatibility is a first-class risk (Bun).** `@cursor/sdk` uses
`@connectrpc/connect` over a Node transport that works under Bun with a valid
**paid** key. A free-tier/exhausted key returns `plan_required` (403) and
rate-limited keys surface as "socket connection closed / API key exchange
endpoint" NetworkErrors — do NOT misread these as a Bun incompatibility. The SDK's
fetch transport is gated behind a `globalThis.Deno` check; **faking that global is
UNSAFE** — 45+ files (`@anthropic-ai/sdk`, `openai`, `elysia`, `mongodb`,
`@google/genai`) platform-detect on `Deno` and would break. Map `plan_required`
and socket errors to clear user messages in `error-handler.ts`.

Since 1.0.37 the package carries a `"bun"` export condition, so
`Bun.resolveSync('@cursor/sdk', …)` in `sdk-loader.ts` loads the flat
single-file build (`dist/bundled/index.js`) instead of the lazily-chunked ESM
build, and `@connectrpc/connect-node` is no longer a dependency. The flat build
is Grok Build's supported Bun path (agent streams default to HTTP/1.1 under Bun).
Its SQLite store uses `bun:sqlite`, but keep `JsonlLocalAgentStore`: the store
location is Clopen's isolation choice (§10.19), not a runtime workaround.
Ripgrep and the sandbox helper still come from the native
`@cursor/sdk-<os>-<arch>` package; without it, search falls back to `rg` on
`PATH`.

Since 1.6.0 the protocol stack is bundled: the only runtime dependency left is
`@statsig/js-client`, and `zod` is a peer (`^3.25 || ^4`) that Clopen's own
`zod` satisfies.

**M. A product rename is a data migration, not a label change.** Cursor became
**Grok Build** (docs at docs.grok.com, keys at grok.com/dashboard/api-keys). The
SDK deliberately kept its published names — `@cursor/sdk`, the `Cursor`
namespace, `CURSOR_API_KEY`, the `.cursor/` folders the editor still reads — so
those stay, while Clopen's engine id moved from `cursor` to `grok-build`.
`@grok/agent-sdk` (formerly `@cursor/bdk`) is not a successor: it is a
bots-as-a-project framework built *on top of* `@cursor/sdk`.

The id was stored in far more places than the engine registry: the provider
row, `chat_sessions`, the `engine` stamp inside every message's JSON, permission
sets, transcript aliases, usage records/totals/budgets, quota cache keys, skill
locations and engine lists, storage refs, subagent and MCP per-engine maps,
every user's settings (`selectedEngine`, `engineModelMemory`, the commit and
artifact generators), the memory model, and the isolated data folder
(`{clopenDir}/engine/<id>`, which holds the agent store chats resume from).
Migration 098 rewrites each one. Two rules it follows:

- **Parse JSON and rewrite known fields; never text-replace.** `cursor` is also
  a pagination key (`usage.backfill_progress` stores `{ cursor: 3988 }`). The
  same trap bit the code rename: a blanket `cursor:` → `'grok-build':` turned a
  `Progress.cursor` field into `'grok-build'`, and only the type checker caught it.
- **Scope the big table through its parent.** Messages are rewritten only for
  sessions whose `engine` is the renamed one, so the multi-GB `messages` table is
  never scanned.

The rename is forward-only: an older Clopen does not know `grok-build`.

**N. 1.0.37 → 1.6.0 adapter changes.**

- *Compaction.* A new `summary` SDKMessage (`running` → `completed` | `error`,
  optional `fallback`) says a compaction ran but carries **no text**; the text is
  an `onDelta` `summary` update. The SDK does not promise their order, so the
  converter writes the `compact_boundary` on `completed` and attaches the text
  whenever it arrives (before or after). A `fallback` kept a trimmed transcript
  and has no summary to show; an `error` changed nothing. Before this, the
  converter's `default` arm swallowed it.
- *Reconnects.* `onConnectionStateChange` reports the SDK's own transport retry
  (`reconnecting`, 1-based `attempt`, `trigger.stallAborted`). It is a **local
  send option** — `send(msg, { local: { onConnectionStateChange } })` — not a
  top-level `SendOptions` field; the top-level spelling does not type-check.
  `connected` needs no event: the next output clears the status.
- *Structured output.* `send({ outputSchema })` returns `RunResult.structuredOutput`,
  but only Claude, GPT and Grok models accept it; any other model fails the run
  with `InvalidArgument` before the model is called. `generateStructured` tries
  it for object schemas and re-sends prompt-only when it is refused; a reply that
  misses the schema (`structured_output_*` codes) still has its text.
- *Errors.* `RateLimitError` carries `retryAfterMs` / `rateLimit.reset`, so the
  message names when to retry; `FeatureUnavailableError` is new.
- *Unchanged on purpose.* `systemPrompt` can now append (`{ append }`) but is
  still enabled per account; `SteerAckOutcome` gained `{ outcome: 'queued' }`,
  which does not matter because Clopen restarts the run instead of steering it.
- *Verification.* Store API and module loading were checked under Bun against
  1.6.0; no live run — no Grok Build key was available — so the compaction
  order and the reconnect payloads come from the type definitions.

> **Global fixes that came out of this** (apply to ALL engines, not just Grok Build):
> the List tool renders its directory listing with `CodeBlock` (monospace), not
> `TextMessage` (markdown); `AgentTool.svelte` hides an empty description line;
> `ContextIndicator.svelte` handles an unknown max context. When an engine's data
> exposes a UI bug, fix it in the shared component, not the adapter.

---

### 10.21 The SDK is not bundled — lazy-load it and never top-level-import it

Engine SDKs are **not** runtime dependencies. They live in `package.json`
`devDependencies` (pinned exact — the single source of truth) and are installed
**on demand** into the clopen-managed dir `~/.clopen/stack/engines`
(`getStackEnginesDir()`), never the user's global bun store or their project.
This is what fixed `bun add -g @myrialabs/clopen` aborting on Windows: bundling
the SDKs dragged 200–300 MB of native CLI binaries into the global install, and
one failed tarball extraction killed the whole thing.

Consequences for an adapter:

- **Reference SDK types only via `import type`.** A plain `import { Foo } from
  '<pkg>'` forces Bun to resolve the package at module-load time — which throws
  for every user who hasn't installed that engine yet. (It used to crash the
  whole backend at boot; since the registry loads adapters lazily it now fails
  only that engine — see §10.24.) `import type` is erased at runtime, so it's
  safe. Resolve the real module at point of use with
  `loadEngineSdk<typeof import('<pkg>')>('newengine', '<pkg>')` from
  `backend/engine/sdk-loader.ts` (which does `Bun.resolveSync(pkg, stackDir)` +
  dynamic import, cached).

- **Audit *every* file in the adapter, not just `stream.ts`.** This is the one
  rule that reliably survives the conversion and then gets violated again,
  because a leftover value import is **invisible in development**: the repo's
  own `node_modules` has the devDependency, so `import { query } from
  '@qwen-code/sdk'` resolves fine locally and only fails for end users, whose
  stack dir is the only copy. Three shipped adapters had exactly this — Qwen's
  `stream.ts` (`query`), OpenCode 1's `server.ts` (`createOpencodeClient`), and
  Pi's `models.ts` + `stream.ts` (`clampThinkingLevel`,
  `getSupportedThinkingLevels`) — all converted after the fact. A plain
  `await import('<pkg>')` is the same bug: it resolves from the process's own
  paths, not the stack dir. `loadEngineSdk` is the only correct seam.

- **It does not even fail consistently for end users — that is why it kept
  shipping.** A global install resolves a bare specifier by walking up to
  `~/.bun/install/global/node_modules`, which is **shared by every globally
  installed package**. So whether the missing SDK crashes depends on what else
  happens to live in that store: the Pi break was reported as "only on some
  devices, mostly fresh installs", and reinstalling bun "fixed" it because that
  rewrites the ambient store rather than the code. Treat "it works on my
  machine / it works after a reinstall" as *no evidence at all* here. Worse,
  when the package does happen to be there, the engine silently runs a version
  clopen never pinned or tested — the version guard only applies to the stack
  dir path.

- **The rule is now enforced, because writing it down three times did not
  work.** `bun run lint` rejects value imports of any `devDependency` from
  shipped runtime code (`bin/`, `backend/`, `shared/`, `scripts/start.ts`), with
  the restricted list derived from `package.json` so a newly added engine SDK is
  covered without touching the config. ESLint cannot see `await import(…)`,
  so `backend/shipped-runtime-imports.test.ts` walks the shipped module graph
  with `Bun.Transpiler.scanImports` — the same transpiler that runs the code, so
  type-only imports are erased exactly as at runtime — and fails on any
  specifier an end user could not resolve, including an undeclared package or
  one reaching into files `package.json` `files` does not ship. Both run in CI
  before `npm publish` (`needs: ci`).

- **Loading is version-guarded.** `loadEngineSdk` refuses an SDK whose installed
  version ≠ the pinned version, throwing `EngineNotReadyError`
  (`reason: 'not-installed' | 'needs-update'`). The stream-manager surfaces that
  message in the chat error surface, telling the user to install/update the
  engine in Settings → Agents → Install. Don't catch-and-swallow it — the readable message
  is the UX.

- **Detection reads the stack dir, not PATH.** `readEngineSdkVersion(pkg)` (used
  by both `getToolStatus` in the Install list and every engine picker
  `status.ts`) checks the SDK's version inside `~/.clopen/stack/engines` — there
  is no CLI-on-PATH probe for engines anymore. `ToolStatus` also carries
  `requiredVersion` + `needsUpdate` so the UI can show "Update required".

The same lazy-load applies to the one non-adapter consumer of the Claude SDK:
`backend/mcp/index.ts::getEnabledMcpServers()` is `async` and lazy-loads
`@anthropic-ai/claude-agent-sdk` only on the Claude path (see
`backend/mcp/README.md`).

### 10.22 Reasoning effort — keep it native, keep it capability-driven

Five of the eight engines expose a reasoning/thinking knob and **no two
call it the same thing**: Claude has `thinking` *and* `effort`, Codex has
`modelReasoningEffort`, Copilot has `inference.reasoningEffort`, Pi
has `thinkingLevel`, and Grok Build has no dedicated field at all — it's one
entry in a generic `ModelSelection.params[]`. Their vocabularies don't
line up either (`minimal` exists only on Codex; `max`/`xhigh` only on
some Claude models; Pi's set is per-model).

The obvious design — normalize everything to `low | medium | high` —
loses information in both directions: it can't express `off`, and it
either hides levels a model does support or offers levels it doesn't.
So the token stays **native and opaque** end to end. `EngineQueryOptions.
reasoningEffort` is a `string` that only the adapter which produced it
(in its `models.ts`) knows how to read (in its `stream.ts`); the
stream-manager, the WS layer, the session row, and the frontend all just
carry it.

Three consequences worth internalizing:

**The model advertises, the UI obeys.** `EngineModel.capabilities.
reasoningControl` (`{ levels, default }`) is the entire contract. The
picker renders a pill when it's present and nothing when it's absent —
which is how OpenCode (and Qwen on endpoints that publish no
capabilities) stays knob-less without a single engine name appearing in the
frontend. Prefer deriving the level list from the SDK's own payload
(Copilot's `supportedReasoningEfforts`, Pi's `getSupportedThinkingLevels`,
Grok Build's `ModelParameterDefinition`, Qwen's `/models` `supported_parameters`,
Cline's catalog `reasoningOptions`)
over hardcoding; only static catalogs (Claude, Codex) spell it out.

**Clamp on the way in.** The token reaching `streamQuery` may be stale —
persisted on a session whose model has since changed, or restored from a
`reasoningDefaults` entry written by an older catalog. Every adapter
validates against its own set and falls back to the engine default
instead of forwarding garbage to the SDK (`clampThinkingLevel` for Pi,
`resolveClaudeReasoning` / `resolveCodexEffort` against the model's own
levels, a literal `Set` for Copilot, a `::`-shape check for Grok Build).

**Encode structure in the value, not in new fields.** Grok Build needs a
parameter *id* alongside the level, so its tokens are
`"<paramId>::<value>"` and `buildGrokBuildModelSelection` splits them back
apart. That keeps `EngineQueryOptions` at one string no matter how
baroque the next SDK's knob turns out to be. Resist adding a second
field for the sixth engine.

The frontend keeps `chatModelState.reasoningEffort` at the **effective**
level rather than "only what the user explicitly picked" — an `$effect`
re-seeds it on every model change from `settings.reasoningDefaults[modelId]`
→ `reasoningControl.default`, and nulls it for knob-less models. That
costs one effect and buys two things: the value sent with the turn always
matches what actually ran (so `MessageEngine.reasoningEffort` in the Raw
view is truthful), and a level valid for the previous model can never
leak into a request for the next one.

---

### 10.23 Switching engine mid-session — replay the branch, and distrust "obvious" boundaries

Continuity is delegated to each engine's native session store, and those
ids are not portable: a Claude session id, a Codex rollout file, an
OpenCode host session, Cline's in-memory transcript. So a chat that
changes engine has nothing for the new engine to resume. Clopen's DB is
the only engine-agnostic record of the conversation, which makes
**replaying the branch as prompt content** the only mechanism that works
for all eight adapters. It lives in `backend/chat/engine-handoff.ts` and
needs no adapter, `AIEngine` or migration change.

**Gate `resume` on the engine that produced the branch, not on the
session.** `chat_sessions.engine` names the *currently selected* engine
(`chat:model-sync` persists it the moment anyone picks one), which in a
switched session is precisely the wrong answer. Walk back to the most
recent **non-user** message and read its `engine.type`; user messages
carry the sender's choice, not the producer's. Feeding a foreign id to an
adapter degrades inconsistently — Codex, Copilot, Pi and Cline catch it
and start fresh (silent amnesia), while OpenCode falls back to the raw id
against a server that never had it, and Claude passes it straight to the
SDK with no existence check.

**Two boundary assumptions failed here; both looked obvious.**

1. *"Replay from the last `compact_boundary` — that's what the engine
   itself was holding."* Only the **Claude** adapter ever emits one.
   OpenCode does not surface its compaction events (`turn.ts` ignores
   `session.compaction.*`) and Pi disables compaction outright
   (`compaction: { enabled: false }`). On 7 of 8 engines the rule
   silently becomes "replay everything from message one" — the unbounded
   case it was supposed to prevent.
2. *"No boundary means it all fit in the source engine's window."* Not
   so. Context editing is explicitly designed around the client keeping
   full history while the server edits it, so a client-side transcript
   that is much larger than the engine's live context is the normal
   case, not an exotic one.

The window is therefore an **estimated token budget**, which every engine
has, rather than a marker only one engine emits.

**Copy a measured default instead of inventing a heuristic.** The rule is
one sentence — replay verbatim; past the trigger, tool results older than
the last N tool uses become a placeholder and tool *inputs* are always
kept — and both numbers are the shipped defaults of Anthropic's
[`clear_tool_uses_20250919`](https://platform.claude.com/docs/en/build-with-claude/context-editing)
(trigger 100k input tokens, keep 3 tool uses, `clear_tool_inputs: false`).
Tool results are the right thing to drop first because they are
re-derivable — the new engine is in the same project directory and can
read the file again — and because clearing them is *measured* to help:
+29% on agentic benchmarks, 84% token reduction on long tool-heavy runs.
Resist adding a fallback ladder on top; a ladder is how a rule becomes
unpredictable.

**Two invariants that are easy to miss:**

- The turn's own user message is already saved and *is* the branch head
  when the handoff runs. Without `excludeMessageId` the transcript ends
  with a verbatim copy of the message the engine is about to answer.
- Attachments need **two** gates: `EngineModel.modalities.input` (what
  the model accepts) and what the adapter carries
  (`shared/utils/attachment-delivery.ts`). They disagree — Codex, Grok Build,
  Pi and Cline have no document path at all, and Qwen's SDK has no image
  or document block, so it dropped every one while the old table said it
  carried them. Copilot forwarded text only until its `blob` attachment
  support was wired up, silently dropping every image despite `models.ts`
  advertising `image: !!supports?.vision`. For OpenCode the carrier is the
  AI SDK package behind each model: `@ai-sdk/openai-compatible` throws on
  a video part (MiMo's catalog says it takes video), and `@ai-sdk/deepseek`,
  `@ai-sdk/cohere` and `@ai-sdk/perplexity` drop parts without a word.
  Measure a package by pointing it at a local endpoint that records the
  request body — the docs and the catalog are not enough.

Finally: the handoff is prepended to the **engine prompt only**. The
persisted `UserMessage` stays clean, so the transcript never reaches the
DB or the timeline, and the user sees nothing but a changed engine.

### 10.24 One adapter must not be able to break every engine

The registry used to import all eight adapters statically. That made every
user's startup depend on every adapter loading cleanly — so when Pi's
`stream.ts` carried a value import of `@earendil-works/pi-ai` (§10.21), the
symptom was not "Pi is unavailable". It was:

```
Clopen v0.4.26
error: Cannot find module '@earendil-works/pi-ai' from
  '/home/rust/.bun/install/global/node_modules/@myrialabs/clopen/backend/engine/adapters/pi/stream.ts'
```

The process died at boot. Someone who only ever used Claude lost the entire
app to an engine they had never selected, with no UI to tell them why.

`ENGINE_LOADERS` in `backend/engine/index.ts` is now the only reference to an
adapter module, and every entry is a dynamic `import()`. Being a total
`Record<EngineType, …>`, a new engine will not type-check until its loader is
registered — the exhaustiveness the old `switch` needed a runtime `default`
branch to approximate.

Four things that were deliberate, and would each be easy to "improve" back
into a bug:

- **The failed load is not caught.** There is exactly one place that decides
  what an unusable engine means to the user — `checkEngineSetup`, whose message
  embeds "Settings → Agents → Install" and renders as a one-click **Open Install** button
  (`frontend/components/chat/formatters/ErrorMessage.svelte`). A second
  handler here would let a broken engine masquerade as a working one. And
  translating a module-load failure into an install prompt is worse than
  showing the raw error: it sends people reinstalling for a bug no reinstall
  can fix, which is exactly how §10.21 stayed alive for three releases.

- **The cache holds a promise, not an instance.** Creation is async now, so
  two concurrent callers racing to build two engines for one project would
  split the abort controller — a cancel that cancels nothing. A failed load is
  evicted rather than cached, so a user can install the engine in Settings →
  Stack and retry without restarting the server.

- **`findProjectEngine` exists so lookups cannot create.** Cancelling a stream
  and routing an `AskUserQuestion` answer both act on a stream that is already
  running, so the engine must already exist. The old code called
  `getProjectEngine` and silently built a fresh instance when it did not —
  an engine with nothing to cancel and no pending question. Reach for
  `findProjectEngine` whenever "not there" is a real answer.

- **`disposeOpenCodeHost` is imported from `adapters/opencode/host`, not
  the barrel.** Shutdown must close that module's process-wide host, but
  importing it through `adapters/opencode` would drag `OpenCodeEngine` into the
  boot graph and undo the whole change. Both paths resolve to the same module
  instance (ESM caches by resolved path), so the singleton is shared.

`backend/engine/index.test.ts` is what keeps this true. It walks the eager
import closure of `backend/index.ts` — following static imports only, the way
the runtime evaluates them — and fails if any adapter's engine class is
reachable, so smuggling the import into some other boot-path file is caught
too. It also asserts each key loads *its own* adapter: mapping `grok-build` to
`ClineEngine` type-checks with zero errors and would route a user's chat
through the wrong SDK, and nothing but that check catches it.

---

### 10.25 Upgrading engine SDKs — the type-checker only sees half of it

The August 2026 pass moved all eleven engine packages to current (Claude
0.3.158 → 0.3.229, Copilot beta.9 → 1.0.9 + CLI 1.0.55 → 1.0.79, Codex 0.135 →
0.147, OpenCode 1.15.12 → 1.18.18, Pi 0.80.10 → 0.84.1, Cline 0.0.65 → 0.0.74,
Grok Build 1.0.24 → 1.0.27, Qwen 0.1.7 → 0.1.8). `bun run check` reported exactly
two errors — and neither of them was one of the three real problems. What the
type-checker cannot see is where the work is:

- **A new *blocking* event is a hang, not a type error.** Copilot 1.0.9 added
  `session_limits_exhausted.requested`: the model request stops until a client
  answers it over `session.rpc.ui.handlePendingSessionLimitsExhausted`. An
  unhandled `case` compiles perfectly and the turn simply never produces
  output. Before shipping an upgrade, diff the event union for anything named
  `*.requested` / `*.asked` / `*_request` and check whether it has a paired
  `.completed` — that pairing is the tell for "someone must answer this".
  Clopen answers `cancel` and surfaces a notification: three of the four
  actions raise the user's AI-credit ceiling, and no auto-approval policy
  covers spending someone's money.

- **A new *informational* message type is silent data loss.** Claude's
  `SDKMessage` grew eight members; two of them (`model_refusal_fallback`,
  `model_refusal_no_fallback`) are precisely the cases a user notices — the
  answer came from a model they did not pick, or no answer came at all — and
  the converter's `default` arm swallowed both. Adapters end their dispatch
  with a catch-all by design, so every SDK bump must diff the union rather than
  trust a clean compile.

- **A static model catalog goes stale on the same clock, and the CLI knows the
  answer.** The Codex bump moved the whole lineup: `gpt-5.6-sol/terra/luna`
  appeared, `gpt-5.3-codex` and the `gpt-5.4` pair left, `gpt-5.5` stopped being
  ChatGPT-only, the context window went 200k → 272k, `minimal` stopped being a
  valid effort and `max`/`ultra` became one. None of that surfaces as a type
  error — a wrong slug fails at runtime, inside the CLI, as somebody's chat.
  Do not transcribe the docs: the shipped binary embeds its own preset table
  (`strings <codex-binary>`, search `"models": [`) with slug, `display_name`,
  `context_window`, `default_reasoning_level`, `supported_reasoning_levels`,
  `visibility` and `priority`. That is what the client actually accepts, and
  `backend/engine/adapters/codex/models.ts` mirrors it field for field. Treat
  the public docs as the second source, not the first — and remember the CLI
  also fetches account-entitled models from the server, so absence from the
  embedded table is not proof of removal (that is why `gpt-5.3-codex-spark`
  stayed).

- **Peer dependencies float even when the SDK is pinned.**
  `@anthropic-ai/claude-agent-sdk` ships no dependencies: `@anthropic-ai/sdk`,
  `@modelcontextprotocol/sdk` and `zod` are peers. `ENGINE_PACKAGES` listed
  only the SDK, so `bun add` resolved all three at `@latest` inside
  `~/.clopen/stack/engines` — a real install carried `@anthropic-ai/sdk`
  0.115.0 while clopen type-checked against its pinned 0.100.1. Same class as
  the typebox float (#362). The peers are pinned explicitly now. When adding an
  engine, read its `peerDependencies`, not just its `dependencies`.

**Known gap, deliberately not closed:** `SDKModelRefusalFallbackMessage`
carries `retracted_message_uuids` — messages the CLI has *withdrawn* after
delivering them. Clopen's `messageId` for Claude is the SDK uuid, so honouring
it is feasible, but it needs a retraction event threaded through
adapter → stream-manager → WS → frontend removal. Until then the refused
partial stays in the transcript above the fallback answer, and the toast is
what explains it.

A second gap worth naming: the SDK's own types can lag the CLI it drives.
`ModelReasoningEffort` still stops at `xhigh` in codex-sdk 0.147 while the CLI
enum runs to `max` and `ultra`, and the SDK never validates — it interpolates
the string into `--config model_reasoning_effort="…"`. Reading the transport,
not just the type, is what made GPT-5.6's top levels reachable. Cast at the SDK
boundary and gate the value in one place (`resolveCodexEffort`), never by a
second copy of the allow-list next to the call site — that copy is exactly what
had gone stale. (The SDK caught up in 0.149 — the union now runs to `ultra` —
so the 0.159 bump dropped the cast and typed the catalog's levels against it.)

The mechanical part of an upgrade is cheap; budget the time for the union
diffs. `/tmp`-installing the old and new versions side by side and diffing the
`type: "…"` literals in each SDK's event declarations found every item above in
minutes.

**A major version can be a different product.** The December 2026 OpenCode
move (1.18.34 → 2.5.1) was not a bump: `@opencode-ai/sdk` + the `opencode-ai`
CLI became the in-process `@opencode/sdk`, with a new API, events, config and
data store, and the adapter was rewritten (§10.17). The tell, before any code:
the official docs' SDK page now described a package with a different name. Read
the vendor's migration guide first, then probe the new runtime with a mock
provider before planning the adapter — every non-obvious point in §10.17 came
from a probe, not from the docs or the types.

**The September 2026 Claude pass (0.3.229 → 0.3.284) added one more trap, and
it is the reverse of the stale-catalog item above.** Here the catalog was
*right* and the binary was behind. `models.ts` listed `claude-opus-5-5`,
`claude-sonnet-5-5` and `claude-fable-5-1`, but the CLI bundled with 0.3.229 is
2.1.229, whose embedded model table predates all three — so picking any of them
failed inside the CLI with `Claude Code 2.1.229 does not support this model;
version 2.1.280 or newer is required`. Nothing in Clopen could have caught it:
the slugs are correct, the types compile, and the engine is installed and
healthy. The rule that follows is bidirectional, because the SDK pin and the
model catalog are one decision wearing two hats:

- Adding a model to `models.ts` is not done until the **pinned** SDK's bundled
  CLI knows the slug. `strings -a node_modules/@anthropic-ai/claude-agent-sdk-<platform>-<arch>/claude | grep -oE 'claude-(opus|sonnet|haiku|fable)-[0-9-]+' | sort -u`
  answers it in seconds, the same read `codex/models.ts` does for Codex.
- Bumping the SDK is therefore a **model-availability change**, not only a type
  change, and belongs in the PR description as one. The Claude CLI ships as a
  platform package of the SDK (`engine-cli.ts` → `claudeCandidates`), so the two
  versions move together and cannot be bumped apart.

Two smaller findings from the same pass, both worth reusing:

- **An unchanged union is itself a result, but only if you diff for it.**
  `SDKMessage` was byte-identical across the 55 versions, which is what made the
  upgrade safe — not the clean compile. Diffing every type's *fields* (not just
  the member names) is what proved it: `Options` gained five optional entries,
  `Query` three methods, and the only removals anywhere were
  `Settings.policyHelpers` and two control requests, none referenced by Clopen.
- **A cast at the SDK boundary erased the two states that decide a toast.** The
  `system:init` payload types `mcp_servers[].status` as a bare `string`, while
  the SDK *separately* exports a richer `McpServerStatus` for a different API
  surface — so the obvious `as 'connected' | 'disconnected' | 'error'` looked
  authoritative and was fiction. `pending` and `needs-auth` are not failures,
  and 0.3.282 made `pending` routine by connecting MCP servers in the
  background. Both the Claude and Qwen converters carried the same invented
  union; the vocabulary now lives once in `toMcpServerStatus`
  (`shared/types/unified/stream.ts`), for the same reason `resolveCodexEffort`
  does.

**`prewarm()` (0.3.284, `@alpha`) was evaluated and declined.** It parks a spare
Claude Code process so process start, auth, tools, plugins and MCP handshakes
come off the first message — but `claim()` can only set `cwd`,
`additionalDirectories`, `model`, `permissionMode`, `maxThinkingTokens`, a
settings overlay, `appendSystemPrompt`, `title`, `agents` and three named
environment variables. Everything else is frozen at `prewarm()`, including the
four things Clopen varies per stream: `mcpServers` (whose tool handlers are
bound to a project via `mcpContext`), `hooks` (the PreToolUse permission hook is
per project + profile), `canUseTool` (its closure captures the per-stream run),
and `env` (git identity is not one of the three claimable variables). A spare is
therefore only reusable inside one `(project × profile × account × identity)`
and holds 230–260 MB while parked, which does not fit the low-spec/VPS target.
If it is revisited: it needs a spare registry keyed on that tuple, a
default-off setting, and a fallback that special-cases `option_not_applied` —
that rejection means the session is **already running**, so the naive
"fall back to `query()`" double-sends the prompt.

**The October 2026 Claude pass (0.3.284 → 0.3.296) found the CLI rewriting
reasoning levels behind the picker's back.** The upgrade itself was quiet —
`SDKMessage` unchanged, every type change additive, and the one behaviour
change (an omitted `permissionMode` now follows the CLI's default) does not
reach Clopen, which always passes `bypassPermissions`. CLI 2.1.296 adds
`claude-haiku-5-5`, and the `haiku` alias now resolves to it. The finding was in
how the CLI builds the request from `thinking` and `effort`, read straight out of
the binary because no doc describes it:

- `thinking: { type: 'disabled' }` is sent only when the model's table entry
  lacks `rejects_disabled_thinking`. Otherwise the field is omitted and the
  model thinks adaptively. The API returns 400 for `disabled` on Opus 5.5,
  Fable 5/5.1 and Sonnet 5.5, so the CLI is protecting the request — but
  Clopen's picker kept offering "Off" on all of them, and it did nothing.
- `effort` is deleted on a model without the `effort` capability (Opus 4.5),
  and `xhigh` exists only from Opus 4.7 on.
- `adaptive` on a model without `adaptive_thinking` becomes a `budget_tokens`
  request.

None of these errors, which is the trap: the catalog's single level list for
every model compiled, ran, and showed options that changed nothing. The levels
are per model now, read from the same table that decides which slugs work
(`strings -a <cli> | grep -oE '\{id:"claude-[a-z0-9-]+",family.{0,1500}'`, then
the `capabilities:[…]` array), and `resolveClaudeReasoning` holds a stored
preference to them — the Codex shape. When the next CLI changes a model's
capabilities, that table is what to diff, alongside the slug list.

**The December 2026 Claude pass (0.3.296 → 0.3.347) is the first one where
the binary would not give up its model table.** The slug list still comes out
of `strings` (CLI 2.1.347 adds `claude-fable-5-2`), but the
`{id:"claude-…",family…capabilities:[…]}` records the October pass grepped no
longer appear in plain text — `xhigh_effort` survives as a single stray string.
The levels for Fable 5.2 were taken from the docs instead (Claude Code
`model-config#adjust-effort-level` for the levels, the model page for
"adaptive, always on"), so they are the second source the Codex item warns
about; re-check them live if a level ever seems to do nothing. The rest:

- **`SDKMessage` grew one member, `system/session_writes_lost`.** The CLI sends
  it as it exits when a full disk or quota kept it from saving the transcript
  or `~/.claude.json`. The `default` arm would have swallowed it; it is a
  warning toast now, because the user's next resume is the thing that breaks.
- **Every breaking line in the changelog missed Clopen, but each had to be
  checked.** Hook matchers must be arrays (they are), `setPermissionMode()`
  resolves `{ mode }` (Clopen only awaits it), `acceptEdits` Bash goes to
  `canUseTool` (Clopen runs `bypassPermissions`), `mcpServersDelivery` defaults
  to `'initialize'` (needs CLI 2.1.326+, and Clopen uses the bundled one),
  `createSdkMcpServer` servers inside `agents` are ignored (Clopen's subagents
  carry none).
- **`settingsDelivery` is pinned to `'initialize'` ahead of its default
  flip.** Clopen sends no inline `settings` or `sandbox` today, so it changes
  nothing yet — it keeps the first one from riding the command line.
- **Auto-compact moved, and Clopen follows it on purpose.** From CLI 2.1.334 a
  1M model's `auto` window is 400K, so a long chat compacts near 367K instead
  of ~967K — the context limit is still 1M. It cuts the re-sent history, and
  with it cost and subscription usage, on every later turn. Clopen leaves it on
  `auto`; forcing 1M (`modelSettings.<model>.autoCompactWindow` or
  `CLAUDE_CODE_AUTO_COMPACT_WINDOW`) would belong to a user setting, not code.
- **`@anthropic-ai/sdk` crossed a major (0.133 → 1.21) with no code change.**
  Clopen never imports it; it is only the peer the agent SDK's types resolve
  against, and the peer range (`>=0.93.0`) admits 1.x. The clean check is the
  evidence.
- **Next bump: MCP SDK v2.** 0.3.340 deprecated the `@modelcontextprotocol/sdk`
  peer; a later 0.3.x replaces it with `@modelcontextprotocol/server` `^2.3.0`
  and changes the type of `createSdkMcpServer().instance`. That release
  touches `ENGINE_PACKAGES` and `backend/mcp/internal/config.ts`, not only the
  pin.

**The late-December 2026 Claude pass (0.3.347 → 0.3.355) was a model pass
more than an SDK one.** The `.d.ts` diff is purely additive
(`copyTranscriptForFork`, `readUsageStats`, the Remote Control host, new
sandbox schema fields) plus one `TerminalReason` member, `conversation_ended`,
which Clopen never switches on. The peers did not move — still
`@modelcontextprotocol/sdk` v1, so the MCP v2 bump above is still ahead.

- **The upgrade is what makes the new models work.** CLI 2.1.355 adds
  `claude-opus-5-6` and `claude-sonnet-5-6` (`strings`, absent from 2.1.347);
  Claude Code's model-config page says Opus 5.6 needs CLI 2.1.354+. Listing
  them on the old pin would have been the 0.3.229 trap again. Their levels
  come from that page (Opus/Sonnet 5.6 = low…max with xhigh, adaptive thinking
  always on), so they get `ALWAYS_THINKING`. Opus 5.6 sits first, ahead of
  Fable 5.2, because the docs now recommend it for most workloads — and the
  first entry is what Git/Artifacts settings fall back to when the engine
  changes.
- **Opus 4.6 and Sonnet 4.6 were dropped as about to retire** ("not sooner
  than" February 5 and February 17, 2027 — six to eight weeks out), which also
  retired the `EFFORT_TO_MAX` level set: every listed model now takes `xhigh`.
  A stored `xhigh`/`off` for either needs no migration:
  `resolveClaudeReasoning` passes an unlisted model's level through, and the
  CLI rewrites what the model cannot take.
- **Two behaviour changes had to be checked against the adapter.** 0.3.349
  makes `query()` copy its options (Clopen builds `sdkOptions` once and never
  mutates it afterwards); 0.3.354 makes `persistSession: false` delete a
  background task's `output_file` on exit (Clopen sets it only on the
  tool-less structured generator, which starts no background task).
- **Opus 5.6 rejects organisations without 30-day retention with a 400.** It
  is left to surface as the API's own message — matching its wording would
  break silently the day Anthropic rephrases it, and only ZDR organisations
  hit it.

**The October 2026 Codex pass (0.147 → 0.159.3) hit both catalog traps and
one quiet regression.** The SDK's `.d.ts` barely moved (`configOverrides`,
`threadSource`, a wider effort union), and the event union was unchanged — so
the risk sat entirely in the CLI-internal files the adapter reads.

- **The rollout patch event moved, and nothing failed.** `patch-rollout.ts`
  recovered Edit/Write contents from a `patch_apply_end` line. The 0.159 CLI no
  longer writes one; the same `changes` map now rides an `event_msg` →
  `item_completed` line whose `item.type` is `FileChange`. The adapter degraded
  exactly as designed — empty `oldString`/`newString` — which is why only a live
  turn that edits a file catches it. The reader accepts both lines now (older
  rollouts still carry the legacy one).
- **The catalog had run ahead of the binary again.** Each preset in the CLI
  table carries `minimal_client_version`; the GPT-6 models already listed in
  `models.ts` needed 0.153/0.155 while the pin was 0.147 — the Claude 0.3.229
  trap above, on a second engine. Read that field on every catalog refresh.
- **A model has two context windows.** `context_window` (272k) is what the CLI
  uses by default; `max_context_window` (872k for the 5.6/6 families) is the
  ceiling for a `model_context_window` override. The SDK bakes `config` once
  per client while the model changes per turn, so Clopen sends one value — the
  catalog's largest — and relies on the CLI clamping it per model (verified:
  2M on `gpt-5.6-luna` → 872k, 872k on `gpt-5.5` → 272k, each less a 5%
  reserve reported as `model_context_window` in `token_count`).
- **A paginated rollout store is on the way.** The 0.159 binary carries
  `paginated_history.jsonl.zst` and a `legacy_to_paginated_v1` migration,
  behind `background_paginated_rollout_migration` and
  `local_thread_store_compression` — both "under development", off by default
  (`codex features list` with a scratch `CODEX_HOME`). When either flips, all
  three rollout readers (`patch-rollout`, `usage-rollout`, `session-fork`)
  break together; check that list on every bump.

**The December 2026 Codex pass (0.159.3 → 0.177.4) was additive again; the
work sat in the catalog.** The `.d.ts` diff only adds optional fields
(`agent_message.phase`, `web_search.call_id`, `TurnOptions.cyberAccessProgram`,
an `indexed` web-search mode) and inlines the MCP content-block type, so the
SDK no longer imports `@modelcontextprotocol/sdk`.

- **Four models joined, one with a new effort level.** `gpt-6.3-astra` (needs
  0.177), `gpt-6.2-sol`/`gpt-6.2-astra` (0.166) and `gpt-6.1-terra` (0.153) now
  head the table's `priority` order. `gpt-6.3-astra` adds `persistent` above
  `ultra` — the effort union already carried it, but no model had offered it
  before, so `REASONING_LEVEL_LABELS` gained a label. The table's
  `context_window` rose to 500k for `gpt-6.1-sol`/`-terra` and `gpt-6.2-sol`;
  every `max_context_window` stayed 872k, so `CODEX_CONTEXT_WINDOW_REQUEST`
  is unchanged.
- **`phase` is read by nothing yet.** It tags an `agent_message` as
  `commentary`, `partial_answer` or `final_answer`. The converter still renders
  every agent message as plain text; styling commentary differently was left
  out of this bump on purpose.
- **`web_search.id` changed meaning.** It is now the exec item id like every
  other item's; the provider's search-call id moved to `call_id`. The converter
  keeps keying the tool block on `id`, which is unique within the thread on
  both old and new CLIs.
- **Still not in the SDK:** fork (the CLI has `exec fork`, the SDK still spawns
  only `exec` and `exec resume`), per-change file content, per-call usage. The
  paginated rollout store and its compression are still "under development"
  and off in `codex features list`.
- **Not verified live.** Every ChatGPT account stored in the dev install had a
  dead refresh token, so no turn ran. The binary still carries the
  `FileChange`/`unified_diff`, `patch_apply_end` and `token_count`/
  `last_token_usage` strings the rollout readers parse, but only a turn that
  edits a file, a fork-and-resume and a `persistent` turn prove the readers.

**The October 2026 Copilot pass (1.0.9 → 1.0.16) changed how the runtime
ships, not just the API.** The `.d.ts` diff was additive and the event union
only lost the experimental `factory.*` events, so `bun run check` passed on
the first try. The work was elsewhere:

- **The CLI package is gone; the runtime is a native binary.** 1.0.9 depended
  on `@github/copilot` and, under Bun, spawned `node <platform-pkg>/index.js`
  (`getNodeExecPath()` returns `"node"` when `process.versions.bun` is set) —
  so Copilot quietly needed Node on PATH in a Bun-only project. 1.0.16 ships
  `copilot-runtime` + `runtime.node` in per-platform optional packages
  (`@github/copilot-sdk-<platform>`) and spawns the binary directly; a live
  turn with `node` removed from PATH works. `ENGINE_PACKAGES.copilot` lost the
  CLI pin. `koffi` only loads for `RuntimeConnection.forInProcess()`, which
  Clopen does not use. `bun add` never removes a dropped pin, so existing
  stack dirs keep the old CLI declared (and installed) on their own.
- **`askUserVariant: "elicitation"` is not reachable on runtime 1.0.90.** With
  only `onElicitationRequest`, the session has **no** `ask_user` tool; with
  `onUserInputRequest` as well, the runtime keeps the legacy shape. Neither a
  `featureFlags` entry, `COPILOT_EXPERIMENTS`, nor `enableExperimentalMode`
  changed that (the binary gates it behind an `ASK_USER_ELICITATION`
  experiment). The legacy `onUserInputRequest` path stays; re-probe on the next
  bump before building a form UI for it.
- **`managedSettings` accepts three rule families.** `Shell`, `Write` and `Read`
  (any case, bare or with a `(glob)` argument). `url`, `memory`, MCP server
  names or anything unknown make `session.create` fail outright, so an
  unvalidated translation of Clopen's policy would break every turn instead of
  restricting it. A managed deny is enforced before `onPermissionRequest` is
  consulted — verified with `approveAll` in place — and the layer is not
  persisted: it must ride every `resumeSession` too. See
  `copilot/permissions.ts`; the hook still covers the other kinds.
- **Instruction discovery is cached per runtime process.** The client outlives
  turns while artifact sync and the user rewrite AGENTS.md and Copilot's
  instruction files. New sessions pass `refreshCustomInstructions: true` (a
  create-only option); resumed ones call `session.rpc.instructions.reload()`.

**The December 2026 Copilot pass (`@github/copilot-sdk` 1.0.16 →
`@microsoft/copilot-sdk` 2.0.13, runtime 1.0.90 → 1.0.126) was a rename plus a
restructure — and the SDK's new default would have undone two earlier fixes.**
`@github/copilot-sdk` is deprecated (its last release is 1.0.34); v2 lives
under the `@microsoft` scope, in `microsoft/copilot-sdk`, and its migration
guide is `docs/v2-breaking-changes.md`. Saved sessions are unchanged.

- **Pin the runtime to a child process.** v2 loads the native runtime *into*
  the host process by default (FFI through `koffi`). For Clopen that means: a
  Rust panic kills the whole server, a hung runtime cannot be killed, a Stack
  update only loads after a restart (the library stays mapped), and the agent's
  commands inherit Clopen's own environment — in process there is no per-client
  `env`, so `NODE_ENV=production` and `CLOPEN_DATA_DIR` would reach `bun test`
  again (the bug OpenCode's shell hook fixes; Copilot has no such hook). The
  adapter passes `RuntimeConnection.forSpawnedStdio({ baseDirectory, env })`
  explicitly — that also overrides `COPILOT_SDK_DEFAULT_CONNECTION`. Verified
  under Bun: the spawned runtime starts in ~4 s and answers `ping` on protocol 4.
- **Options are nested now.** Client: `mode: 'coding-agent'` is required,
  `gitHubToken`/`useLoggedInUser` → `github.*`, `baseDirectory`/`env` → the
  runtime connection. Session: `SessionConfig`/`ResumeSessionConfig` →
  `CreateSessionOptions`/`ResumeSessionOptions`, with `onPermissionRequest` →
  `permissions.onRequest`, `onUserInputRequest` → `interaction.*`,
  `streaming`/`onEvent`/`includeSubAgentStreamingEvents` → `events.*`,
  `reasoningEffort` → `inference.*`, `managedSettings` → `policy.*`,
  `skillDirectories` → `skills.directories`, `mcpServers` → `mcp.servers`,
  `availableTools` → `tools.*`, `refreshCustomInstructions` →
  `instructions.*` (create only). Don't shallow-merge two option objects: a
  nested key replaces the whole group. `ModelInfo` became the generated
  `Model`, field for field.
- **Sub-agent attribution lost its shortcut.** `data.parentToolCallId` is gone
  from messages, usage and tool events (turn and call-failure events keep it).
  The envelope's `agentId`, mapped on `subagent.started`, is the only link left,
  so the map is no longer cleared on `subagent.completed` — a late
  `assistant.usage` would otherwise land in the main turn.
- **Ask-user is matched by request, not only by recency.** The callback now
  carries the `requestId` of its `user_input.requested` event, which names the
  toolCallId. The adapter uses it when that event came first and falls back to
  the latest captured `ask_user` call. The tool stays on the `legacy` variant:
  `elicitation` turns its input into a JSON-schema form the AskUserQuestion
  converter does not read — a form UI is its own piece of work.
- **New events wired in.** `tool.shell_output` (live, append-only chunks per
  tool call, never replayed) feeds the background-task popover in place of the
  recent lines `tasks.getProgress` keeps; the poll stays as the fallback for a
  shell no buffer covers. `session.compaction_complete` (not `_summarized`,
  which may still be discarded) writes the same `compact_boundary` + synthetic
  summary pair Claude does. `session.quota_observation` maps to `rate_limit`
  when the account is refused or a budget is at ≤ 10 %, which makes
  stream-manager read the quota mid-turn.
- **Auto now edits with `apply_patch`.** Auto routes Free accounts to GPT
  models (`gpt-6-luna` in practice), which edit through OpenAI's freeform
  `apply_patch`: the tool's `arguments` is the raw V4A patch **string**, not an
  object, and it rendered as `Unknown:apply_patch`. It maps to the canonical
  `Patch` tool (same as OpenCode and Cline), with the first `*** … File:`
  header as `filePath`. Its permission request is `kind: "write"` with no
  `toolName`, so a Clopen `write` deny still blocks it.
- **What Auto picked is reported — stamp it.** `session.auto_mode_resolved`
  names the model before the first call (`chosenModel`, plus a selection
  reason); each root `assistant.usage` repeats it as `model` +
  `modelDisplayName` with `isAuto`. The converter records it as
  `MessageEngine.routedModel` on the turn's messages (`model` stays `auto`),
  and the model picker and context indicator show "Auto · GPT-6 Luna". On
  Copilot Free `models.list` is empty — Auto is the only choice, so this is
  the only place the real model shows.
- **The rename needs a migration path.** `LEGACY_ENGINE_PACKAGES` keeps a
  machine with only `@github/copilot-sdk` in its stack dir on "installed, needs
  update" (and out of the OpenCode bootstrap) until Stack's Update installs the
  new package and the prune removes the old one.
- **Verified live in part.** Signed-in turns on Copilot Free ran in the dev
  app: chat, file edits, shell, MCP browser tools, resume, and seven ask_user
  rounds each answered into the right tool call. A sub-agent, a background
  shell's output and a compaction still need to be seen in the app.

**The Qwen pass (0.1.8 → 0.1.17) retired two workarounds whose cause had
already been fixed — re-check a workaround's TODO condition against the bundled
CLI on every bump, not only when the changelog mentions it.**

- **The SDK can learn a flag before its CLI does.** `QueryOptions.forkSession`
  already existed in 0.1.8 and pushed `--fork-session`, but the 0.1.8 CLI had
  no such option, so `session-fork.ts` copied the chat JSONL instead. 0.1.17's
  CLI forks natively (`sessionService.forkSession(src, randomUUID())`), so the
  adapter now passes `resume` + `forkSession: true`. Two details: the CLI mints
  the fork id itself and rejects `--session-id` next to `--resume`, so the new
  id is only known from the stream; and `--fork-session` on a missing source
  exits with code 1, so the on-disk existence check stays in front of it
  (`qwen/session-store.ts`). Grep the CLI's option table
  (`dist/cli/chunks/`), not the SDK's `.d.ts`, to know what actually works.
- **AskUserQuestion had been fixed upstream since at least 0.1.8 — but
  re-enabling it exposed four Clopen-side faults, each invisible in the UI.**
  `handleOutgoingPermissionRequest` forwards `updatedInput` through
  `buildAllowConfirmationPayload`, so the `excludeTools` block outlived its
  cause. What it had been hiding:
  1. *Answer keys.* The CLI reads `answers` by question **index** and silently
     drops other keys (`parseAnswerQuestionIndex`), then tells the model "No
     valid answers were provided." The frontend keys by question **text**
     (Claude's shape). `toQwenAnswers` re-keys at the adapter boundary.
  2. *The prompt stream closed stdin after 60 s.* A one-shot prompt iterable
     completes immediately; the SDK then waits for the first `result` or
     `timeout.streamClose` (60 s) and ends the CLI's stdin. The CLI's
     `markInputClosed` rejects every pending and future control request, so in
     any turn longer than a minute AskUserQuestion, write approvals and
     interrupt all failed with "The host could not present the required
     approval". `openPromptStream` keeps the iterable open until `result`.
  3. *`timeout.canUseTool` above 10 min is ignored, not clamped.* The SDK
     forwards it to the CLI, which accepts at most `MAX_CAN_USE_TOOL_TIMEOUT_MS`
     (600 000) and otherwise keeps its 60 s default. The old
     `2_147_483_647` therefore meant "60 s".
  4. *The converter rewrote failures into answers.* It replaced every AUQ
     tool_result with the user's answers, so a call the CLI had cancelled showed
     as answered while the model was told the opposite. Errors pass through now.
  The SDK's message router also `await`s each control request, so while a
  question is open nothing else is read from the CLI — the transcript stalls
  until the user answers. That is upstream behaviour; it is harmless once
  stdin stays open, but it is why the stall looked like a hang.
- **Managed auto-memory holds the turn's `result` hostage.** On by default in
  the 0.1.17 CLI: after every turn an extraction agent (up to 5 model calls,
  2 min) runs, and `result` is only emitted after it — the chat sat on
  "working" with the interrupt button up, spending the user's tokens on
  memories written to the CLI's own store, which no other engine reads.
  `environment.ts` points `QWEN_CODE_SYSTEM_SETTINGS_PATH` at a Clopen-owned
  file that sets `memory.enableManagedAutoMemory` / `enableManagedAutoDream`
  to `false`; the system tier outranks `~/.qwen` and the repo's `.qwen/`.
- **Reproduce engine bugs against a fake endpoint, not by reading minified
  code.** A 40-line `Bun.serve` that speaks OpenAI SSE and scripts the model's
  tool calls ran the real bundled CLI through every failure above in seconds,
  with `timeout.streamClose` shortened to replay the 60 s case.
- **`cli.js` is a loader now.** It shrank from a single 400k-line bundle to an
  11-line entry over `dist/cli/chunks/`, so every `cli.js:<line>` citation in
  the adapter went stale at once. Cite the symbol (`sanitizeCwd`,
  `FORK_PLACEHOLDER_RESULT`, `parseAnswerQuestionIndex`), never a line.
- **Effort is honoured only where the endpoint says so.** The SDK's `effort`
  is turned by the CLI into the provider's own field (`reasoning_effort`,
  DashScope `enable_thinking`, …) and clamped to what it believes the endpoint
  accepts. Clopen shows the selector only when the model's `/models` entry
  lists `reasoning_effort` in `supported_parameters` (OpenRouter); DashScope and
  Fireworks publish no capability data, so no selector. When the CLI declines
  an effort, `Query.getInitialEffortStatus()` says why and the adapter logs it.

**The December 2026 Qwen pass (0.1.17 → 0.1.56, bundled CLI 0.24.7 →
0.30.5) changed one default and nothing else Clopen depends on.** The SDK's
`SDKMessage` union is identical; the additions are `terminal_reason` on
`result` and a `workflowMode` option with `Query.get/setWorkflowMode()`. Every
CLI symbol the adapter leans on is still there and unchanged —
`enableManagedAutoMemory`/`enableManagedAutoDream`,
`QWEN_CODE_SYSTEM_SETTINGS_PATH`, `MAX_CAN_USE_TOOL_TIMEOUT_MS`,
`parseAnswerQuestionIndex`, `--fork-session`, `sanitizeCwd`, the two Agent
placeholder strings, and `PROJECT_SKILL_DIRS` (`.qwen`, `.agents`). The SDK
still spawns the CLI on `process.execPath`, i.e. on Bun, and the 0.30.5 CLI
starts there; its own deps moved to zod 4 and MCP SDK 1.32, which bun nests
under the SDK.

- **`agents.defaultBackground` is new and defaults to `true`.** Every
  sub-agent without an explicit `run_in_background` would run in the
  background. It does not break the run: in headless mode the CLI holds
  `result` until `hasUnfinalizedTasks()` is false and feeds each completion
  back as another round of the same turn — the old CLI already did, which is
  why closing stdin after `result` never killed a background agent (on EOF the
  session calls `abortTaskRegistries()` first, so it would). Clopen pins it to
  `false` in its system settings anyway: that is the previous behaviour, it is
  how Claude Code behaves under the SDK ("a subagent runs in the background
  only if you pass `run_in_background: true`" — its terminal, desktop and IDE
  surfaces are the ones that force background), and Qwen reports background
  agents only by their bookends, with no host control to read or stop them.
  An explicit `run_in_background` from the model still wins.
- **New settings that default on but stay inert under Clopen.**
  `model.catalogRefresh` downloads the models.dev catalog at most once a day —
  Clopen reads `/models` itself, but the download is harmless and was left on.
  `tools.workflowsEnabled` (the Workflow tool and its `workflow`/`ultracode`
  keyword trigger) defaults off. The daemon-only additions (`qwen serve`
  cleanup, transcript compaction, Generated UI) do not run in an SDK session.
- **Diff the settings schema, not only the `.d.ts`.** The behavioural change
  lived in the CLI's settings table (`type:"boolean",…,default:true`), which a
  diff of default-true keys between the two bundles surfaced in one command.

**The October 2026 Pi pass (0.84.1 → 1.1.0) traded the bespoke MCP bridge for
Pi's own client.** `bun run check` found one error (`preflightResult` now
receives a disposition string and is no longer called on rejection — the
rejection throws, so the old "not accepted" notice was dead). The 0.86/0.87
breaking changes (`TranscriptContext`, canonical `SessionManager` context,
`shouldStopAfterTurn`) touch nothing Clopen calls. The real work was MCP:

- **SDK sessions don't load the built-in MCP/codemode/tool_search
  extensions** — the CLI does. Add `createMcpExtension()` to the resource
  loader yourself, and pass `loadConfig`, `logPath`, `openUrl` and
  `updateConfig`: every default falls back to Pi's `getAgentDir()`, i.e. the
  user's real `~/.pi/agent`, not the isolated `agentDir` the session got.
  Servers carrying an `Authorization` header never touch Pi's OAuth store.
- **A `tools` allowlist drops every tool registered later.** MCP tools register
  when their server connects, after the session exists, and the allowlist
  filters them out. The built-ins go in as the `defaultTools` setting instead,
  denied ones in `excludeTools`; custom and extension tools stay enabled.
- **`session_start` is not automatic, and neither is `session_shutdown`.**
  `bindExtensions({})` connects the servers (the first prompt waits up to 10 s
  for `direct` ones); `dispose()` does **not** emit `session_shutdown`, which is
  the only thing that closes them. Without the explicit emit every turn leaks
  one connection per server.
- **The MCP extension reports failures only through `ctx.ui.notify`**, a no-op
  in an SDK session: a server that never connected (wrong port, 401) simply left
  its tools missing. `pi/mcp.ts` hands the extension a context whose `notify`
  writes to the debug log.
- **Login flows can need app context the CLI supplies on its own.** Sign in
  with ChatGPT (`openai`, new in 0.99) throws "requires a device ID (UUID) for
  this installation" unless `ModelRuntime.login(…, { getDeviceId })` is given
  one; the CLI keeps it in its global settings, Clopen in the `settings` table
  (`getPiDeviceId`). Diff `LoginOptions` on every bump. The same pass added an
  SDK `loginLabel` per OAuth provider, which now wins over Clopen's own labels.
- **`CredentialStore.modify` must be a real lock.** Pi's refresh re-checks
  expiry *inside* `modify` and relies on the store to serialize per provider —
  "cross-process too where the backing store supports it". `DbCredentialStore`
  read, refreshed and wrote with no lock, and Clopen builds one store per
  stream and per model-list refresh, so two turns could spend the same rotating
  refresh token; OpenAI and Anthropic then revoke the grant
  (`refresh_token_invalidated`). Writes now go through a process-wide
  per-account `createKeyedLock` (`backend/utils/keyed-lock.ts`), re-login and
  edits included. Cline's `resolveClineAuth` had the same race and shares the
  fix.
- **A `manual_code` prompt is either a fallback or the only way in.** Pi races
  "paste the redirect URL" against its loopback callback and aborts the prompt
  (`AuthPrompt.signal`) when the callback wins; Anthropic's copy-code method
  asks for the same kind with nothing to race. A signal alone doesn't decide it
  (a flow whose port was taken still passes one), so the login handlers probe
  the auth URL's loopback `redirect_uri` (`hasLoopbackCallbackListener`) and
  send `optional`; `OAuthBrowserStep.svelte` folds an optional paste away on a
  local connection and asks for a required one outright.
- **`invalid_grant` right after a successful ChatGPT sign-in was upstream**
  (earendil-works/pi#10258, same in Pi's CLI, closed 2026-10-02; 1.0.3 also
  fixed a `refresh_token_invalidated` after a refresh cancelled mid-flight). The
  login error still explains it should it recur.
- **1.0.1 dropped `npm-shrinkwrap.json`.** Pi's own packages depend on each
  other with `^` ranges, so a Stack install of 1.1.0 would have taken whatever
  `pi-mcp`/`pi-tui`/`pi-codemode`/`pi-telemetry`/`chord` 1.x was newest — the
  typebox/peer float (#362) again, one level down. Every sibling is declared in
  `package.json` and listed in `ENGINE_PACKAGES.pi` now; their third-party
  dependencies are exact pins, so nothing else floats.
- **Provider ids get renamed.** 1.0.3 turned `azure-openai-responses` into
  `azure`; accounts, chat sessions and saved model choices keep the id they were
  made with. `canonicalPiProviderId` (`pi/credential.ts`) reads every incoming
  and stored id through one rename map instead of migrating each store, and a
  credential is rewritten under the new id on its next save. Add future renames
  there.
- **Sign in with ChatGPT no longer degrades when its port is taken** (1.0.1):
  it fails with "Port 1455 is in use". Codex's browser login listens there
  first and moves on when it can't, so in Clopen the holder is usually another
  pending sign-in; the login error says that rather than pi's "another pi
  session".
- **Cache warming is on by default** (`cacheWarming: "streaming"`): during long
  tool runs Pi re-sends the prefix when it estimates ≥ $0.05 of avoided
  cache-miss cost. Left at the default; it is billed and not visible in
  Clopen's usage.
- **New dependencies** (`pi-mcp`, `pi-codemode`, `quickjs-wasi`, `chord`,
  `pi-telemetry`): the MCP client loads only when a session has servers,
  codemode only when activated, and `pi-telemetry` is type contracts. `chord`
  pulls an `esbuild` whose postinstall Bun blocks, but no file in
  `pi-coding-agent/dist` imports `chord` at all.

**The December 2026 Pi pass (1.1.0 → 1.10.0) compiled clean on the first
try.** Every API Clopen calls is unchanged (`SessionManager.create/list/
forkFrom/inMemory`, the `AgentSessionEvent` union, `LoginOptions`,
`CreateAgentSessionOptions`, `createMcpExtension`, `clampThinkingLevel` /
`getSupportedThinkingLevels`), and none of the breaking changes in between
(`SessionManager.open`, `getShellConfig`, `showCacheMissNotices`, telemetry,
`openrouter-images`, readonly `render()`, codemode `reachesTools`, …) touches
it. What the compile hid:

- **Cache warming went from "during a run" to "between runs".** 1.5.1 changed
  the `cacheWarming` default from `streaming` to `idle`: Pi re-sends the prompt
  prefix for up to 30 minutes after a run when it estimates ≥ $0.05 of avoided
  cache-miss cost. Those are billed requests Clopen never shows. Clopen ends
  the session after every turn, so `idle` should never fire, but every
  `SettingsManager.inMemory` in `pi/stream.ts` now sets
  `cacheWarming: 'streaming'` so that stays true if the session lifetime ever
  changes. It is a global-only setting — `inMemory` writes its argument as the
  global scope, which is why it takes effect there.
- **The packaging moved twice.** Since 1.3 Pi pins its siblings exactly again
  (no more `^`) and no longer depends on `chord`; since 1.5 `pi-ai`,
  `pi-agent-core` and `pi-mcp` all import a new `@earendil-works/pi-schema`. `pi-schema` is now declared and
  listed in `ENGINE_PACKAGES.pi`; `chord` is gone from both, and the post-install
  prune (§10.28) removes it from existing stack dirs. Every sibling stays listed
  even though they are pinned today, so a release that loosens them again
  cannot mix into an install.
- **Tool arguments are validated by `pi-schema`, not TypeBox** (1.5). A TypeBox
  schema is still JSON Schema, so the `Agent` and `AskUserQuestion` tools
  (`pi/agent-tool.ts`, `pi/ask-question-tool.ts`, plain
  `Type.Object/String/Array/Boolean`) work unchanged. TypeBox-only features
  (`Type.Refine`, codecs, `Format.Set`) would be silently ignored. Loosely typed
  arguments are coerced before validation (`"true"` → `true`, one value → a
  one-item array).
- **New models are picked up without code.** The catalog is read from
  `ModelRuntime` at runtime: GPT-6.3 Astra (`low`…`max`, no `off` — the
  picker's level list and `clampThinkingLevel` already handle that),
  `google-ai-ultra`, `qwen-token-plan-individual-cn`.

**The October 2026 Cline pass (0.0.74 → 0.0.92) compiled clean on the first
try** — every change to the public types is additive, and the five `@cline/*`
packages still release in lockstep with exact pins on each other, so only
`@cline/sdk` and `@cline/agents` need bumping. What the compile hid:

- **The catalog is no longer chat-only.** `ModelInfo` grew `operation`
  (`language`, `transcription`, `image-generation`, …) and `modalities`;
  `vercel-ai-gateway` alone lists 46 transcription / image / video models, and
  ElevenLabs is a provider with nothing but speech-to-text. The SDK filters its
  own pickers with `supportsChatModalities`, which `@cline/sdk` does not
  re-export, so `isClineChatModel` (`cline/models.ts`) mirrors it and gates both
  the model list and the provider presets.
- **Reasoning became catalog data.** Each model carries `reasoningOptions`
  (`toggle`, `effort` with its own tier list, `budget_tokens`), and the `Agent`
  snaps `reasoningEffort` to the nearest advertised tier itself. Cline's
  selector is now built from that: `off` only where there is a toggle or a
  `none` effort, `auto` sends nothing, `on` for toggle-only models, and
  budget-only models (Claude Sonnet/Haiku 4.5) get no selector — there is no
  level to map a budget to.
- **The finish-reason union grew `content-filter` and `unknown`.** A filtered
  turn with no output now fails the run with an actionable SDK message; one cut
  short mid-answer finishes normally, so the converter adds a notification.
  `unknown` is never treated as a completed turn by the SDK.
- **New message parts can't render yet.** `media` (generated images) and
  provider-executed `tool-call`s (`execution: 'provider'`, from `modelTools`)
  have no unified block. Media becomes a text trace; provider tool calls are
  skipped, since no local result ever arrives to close them. Clopen passes no
  `modelTools`, so the latter only matters if that changes.
- **Retries moved into the SDK.** The run loop now retries transient provider
  errors (429, 5xx, network) with backoff when the failed attempt emitted
  nothing, and compacts + retries a turn truncated at the output limit. The
  adapter's error mapping only sees what survives those retries.

**The December 2026 Cline pass (0.0.92 → 0.2.3) also compiled clean on the
first try, and needed no adapter change.** The jump to `0.2.x` is a version
line, not an API break: the five packages still release in lockstep, and every
`@cline/sdk` export the adapter loads (`Agent`, `createBuiltinTools`,
`createTool`, `getClineDefaultSystemPrompt`, `Llms`, the provider auth and
config helpers) is unchanged. Most of the changelog is about the hub daemon,
plugins, cloud sessions and SSH remotes, which belong to `@cline/core`'s
session runtime; Clopen drives the stateless `Agent` and never starts any of
them. What does reach Clopen:

- **`max` reasoning reaches the provider.** The gateway used to turn it into
  `xhigh`, so the selector's `max` level was silently the same as Extra High.
  Off is honoured on every provider whose catalog entry advertises it.
- **Retries tightened.** Model requests retry at most 3 times (was 5), a
  stream that drops after reasoning only is retried, and exhausted mid-stream
  retries no longer multiply into a whole-turn retry. The `status-notice`
  kind `provider_error_retry` the converter maps is unchanged.
- **Compaction got cheaper and less eager.** Images count a flat 1600 tokens
  instead of their base64 length, the post-compaction estimate no longer runs
  ~7x high, and auto compaction is skipped when the model's input limit is
  unknown. The Anthropic and Bedrock prompt cache now advances through tool
  loops.
- **The catalog dropped models.** OpenAI ids the upstream catalog marks
  deprecated (`gpt-4o`, `gpt-4.1`, `gpt-5`, `gpt-5.1`, `o3`, …) are gone, and
  dozens of providers changed their default model. A chat still pointing at a
  dropped id keeps sending it: `getClineModelInfo` returns `undefined`, so
  only the reasoning selector disappears, and whether the call succeeds is up
  to the provider.
- **`@cline/core` now depends on `ollama`** (local model management), adding
  to the stack-dir install, not to anything Clopen loads on the chat path.

---

### 10.26 One engine instance, many chats — per-stream state cannot live on it

A user with two chats streaming in one project pressed **Stop** in one of them.
Both stopped.

`getProjectEngine(projectId, type)` returns one instance per project, and the
adapters read that as "one stream at a time". Every one of the eight kept the
running stream's handles in instance fields:

```ts
private activeController: AbortController | null = null;
private activeQuery: Query | null = null;          // opencode: activeSessionId,
                                                   // activeServer, activeHolder
```

Clopen's stream-manager has always allowed concurrent streams — one per
`(project, chat session)`, not one per project. So the second chat to start
overwrote the first chat's handles, and `cancel()` operated on whatever was in
the fields:

- **Stop hit the wrong chat.** With chats A and B streaming, cancelling A ran
  `client.session.abort(activeSessionId)` — B's id. Both died. Before a
  frontend fix that made Stop target the *viewed* session, the mis-target on
  each side cancelled out and the bug read as "Stop needs two presses".
- **`isActive` lied.** The first stream's `finally` nulled the shared fields,
  so the instance reported idle while the second was still running. Engine
  retirement (§10.14's successor: evict now, dispose once idle) took that at
  face value and disposed the engine mid-answer — the exact bug retirement was
  built to prevent.
- **Resources leaked.** OpenCode's `activeHolder` is the pool hold that keeps a
  per-Profile server from being reaped. The second stream overwrote it, so the
  first stream's hold was never released and that server was pinned forever.
- **Replies went to the wrong server.** Two chats on different Profiles sit on
  different pooled servers; permission and question replies read
  `this.activeServer`, so one chat's approval was POSTed into the other's
  server and its own tool call sat waiting.

The fix is structural, not a guard: per-stream state moved into an
`EngineRuns<XxxRun>` registry ([`adapters/run-registry.ts`](../adapters/run-registry.ts))
keyed by the AbortController the caller passed to `streamQuery` — the same
object `StreamState.abortController` holds, so the stream-manager and the
adapter already agree on it without minting an id. `isActive` counts runs, the
stream's `finally` retires only its own, and each adapter implements teardown
once in `stopRuns(targets)`.

Three details worth keeping:

- **`cancel(owner)` takes a required parameter.** An optional one invites
  `cancel()` at a call site that has a specific stream in mind, which is the
  original bug with a nicer signature. Stopping every run is `dispose()`'s job.
- **An owner that has already finished cancels nothing.** The tempting fallback
  — "not found, so stop what's left" — reproduces the bug exactly: the runs that
  are left belong to other chats. This is the case `run-registry.test.ts` pins.
- **Release shared resources after the RPC, not before.** OpenCode 1's pool
  hold was handed back only once `session.abort()` had returned; releasing first
  could let the server be reaped out from under that very call.

One boundary this does **not** cover: `isActive` counts streaming runs, so a
`generateStructured` call in flight still reads as idle. Those run on the global
singleton tier (`initializeEngine`), not the per-project one, so they are a
separate problem — but if a future engine routes one-shot generation through a
project engine, it has to register a run like everything else.

What made this survive so long is that the contract doc *taught* it: invariant 2
used to read "Streaming state lives on the instance … automatically isolated
per-project". It was true about projects and silently wrong about chat sessions.
When an invariant is scoped, write down what it does **not** cover.

---

### 10.27 A tool id is scoped to the SDK session that minted it

The Task Progress panel showed a plan that could never finish. Turn 1 created
three tasks and completed them; turn 2 created two more and, as the user put it,
"updated 1-2 instead of continuing from 4". The count settled at half done and
stayed there.

`TodoWrite` sent a full snapshot per call, so reading it was "take the last
one". The Task tools that replaced it (`TaskCreate` / `TaskUpdate`, SDK
0.3.142+) are deltas — one task per create, patched by `taskId` — so the panel
replays them. The replay keyed tasks on a **single counter over the whole
conversation**, on the assumption that the engine numbers tasks the same way.
It does not. Clopen sends every turn with `forkSession: true`, so each turn runs
under a fresh SDK session whose task store starts empty and **whose ids restart
at 1**.

Reading it out of the database made the damage exact. In one real session turn 6
created ten tasks (ids 1-10), turn 7 created seven more that the engine also
numbered 1-7, and turn 9 three more numbered 1-3. The replay handed turn 7's
creates the synthetic ids 11-17 while turn 7's updates still said 1-7 — so every
later turn's status landed on **turn 6's rows**, and its own tasks never left
`pending`. The panel read 10/20 = 50% forever, and the header named a turn-6
task while the agent worked on a turn-9 one. Replaying that same session through
the fix yields 3/3.

The engine had been saying so all along: across the whole database, every
`TaskList` call answers `No tasks found`, each one issued in a turn *after*
tasks were created. An empty store per fork is not an edge case, it is the
normal shape.

So the id namespace is the SDK session, and the rules that follow are worth
keeping for any future delta-keyed tool:

- **Key per session, not per conversation.** A create arriving under a new
  `message.sessionId` starts that session's list from scratch. The same
  reasoning as §10.23: an SDK session id is only meaningful to the engine that
  minted it, and so is anything numbered inside it.
- **Only creates open a namespace; updates never do.** A turn that patches
  without creating is a continuation, and clearing on it would discard the list
  those patches refer to — the case if the engine ever persists its store
  across a fork.
- **Prefer the id the engine reports over one you derive.** `TaskCreate`'s
  result reads `Task #4 created successfully: …`; parse it, and fall back to
  counting *within the namespace* only while the result is still in flight.
  The old counter was not wrong because counting is wrong, it was wrong because
  it counted across a boundary the ids do not cross.
- **Do not invent a row for an id you never saw created.** The old `upsert`
  defaulted a missing subject to the id, so a stray patch entered the list as a
  task literally labelled `7` — reachable whenever the loaded message window
  opens partway through a turn. Skip it unless the patch names the task.

Two pieces of dead code hid the bug's surface. The replay read
`item.result?.content` for `TaskList` snapshots, but that widget consumes the
**raw** message list while `ToolUseBlock.result` is populated by the grouper
that feeds the rendered list — across 2140 stored Task blocks, not one carries a
`result`. And what it tried to parse (`{ tasks: [...] }`) is not a shape
`TaskList` returns; its result is prose. A branch that cannot fire will not tell
you its premise is wrong, so the replay lives in
`frontend/utils/chat/task-progress.ts` now, behind unit tests that state each
scenario, rather than inside a `$derived` where no test could reach it.

### 10.28 Managed stack dirs never shed anything on their own

Every managed stack only ever grew. Three independent mechanisms, one shape:

- **Engines (`~/.clopen/stack/engines`).** `bun add` only adds or re-pins, so a
  package dropped from `ENGINE_PACKAGES` / `ENGINE_CLI` stays declared — and
  installed — forever. Worse, `bun remove` is not enough either: dropping a
  package that carried per-platform optional dependencies leaves the platform
  package in `node_modules`, absent from `bun.lock` and untouched by
  `bun install --force` (measured: ~330 MB for a retired Copilot CLI). A
  successful engine install now runs `pruneStackDependencies`
  (`install-runner.ts`): `bun remove` whatever `knownStackEnginePackages()` no
  longer lists, then `sweepOrphanedModules` deletes every top-level module
  `bun.lock` does not resolve (plus dangling `.bin` links). The lockfile is the
  authority — without a readable one nothing is deleted. Removing a top-level
  declaration is safe while an older SDK still depends on the package: bun keeps
  it as a transitive dependency. The prune is skipped while another install
  shares the dir, because that install's extracted files may not be in the
  lockfile yet; the last install to finish cleans up.
- **Embedding (`~/.clopen/stack/embedding/<version>`).** A version bump downloads
  into a fresh directory and nothing read the old one again. Other version dirs
  (and stale `.partial` staging dirs) are removed once the current version has
  **loaded** — gated on the load, so a failed upgrade keeps the previous
  artifact.
- **Chrome for Testing (`~/.clopen/bin/chrome/<platform>-<buildId>`).**
  `chrome@stable` installs each build beside the last, and the resolver took the
  first `readdir` entry — alphabetical, so after an update it kept launching the
  **oldest** build (`mac_arm-140…` sorts before `mac_arm-141…`). It now sorts by numeric build id, and superseded builds are
  deleted at server startup, before anything can launch one: right after an
  update the old build may still be running, and deleting a live app bundle
  (macOS) or a locked executable (Windows) is not safe.

The rule for any future managed stack: decide at creation time **who removes
what replaced it**, and gate the removal on the replacement being proven usable.

### 10.29 Every engine retries in silence — say why the turn is stuck

**Symptom.** On OpenCode's free models a chat would, after a while of use,
never finish: no output, no error, no hint whether it was a limit, an outage or
a bug. Switching on a VPN "fixed" it for a while.

**What was actually happening** (reproduced against a local stub provider and
confirmed in the OpenCode server log of the affected install):

- OpenCode retries a failed model request itself and honours any `retry-after`.
  An exhausted free tier answers 429 "Free usage limit reached" with a long
  `retry-after`; OpenCode then waits — an hour in the reproduction. Its only
  sign is `session.status: { type: 'retry', attempt, message, next }`, which
  the adapter ignored, so the chat showed a spinner for the whole wait. A
  provider that never answers costs 300s per attempt (header timeout) before the
  first retry is even announced.
- The free tier ran out because Clopen itself spent it. Memory extraction runs
  after every turn on the model chosen under Settings → Models → Memory — on
  that install, the same free model. ~6,000 background sessions against ~200
  chat sessions; each one made **two** model calls (OpenCode titles an untitled
  session with a second call); a timed-out extraction dropped its HTTP request
  but left the server-side session retrying; and every queued entry backed off
  on its own, so a limit was hit again and again. The quota appears to be per
  IP — hence the VPN.

**The same silence, measured on every engine** (429 / 503 / no answer):

| Engine | Native retry signal | Before |
|---|---|---|
| Claude | `system/api_retry` (10 retries, ~3 min) | dropped → 3 min of spinner, then the error |
| Codex | `error` "Reconnecting... n/5" | **thrown as fatal** — the turn died on the first transient blip while Codex was still retrying; a provider that never answers: 7+ min with no event at all |
| Qwen | `system/retry` (first one only after ~90s of SDK-internal retries; 60s apart) | dropped; its cause is never on stderr (the SDK forwards CLI stderr only at debug level) |
| Copilot | `model.turn_retry` after `model.call_failure` | dropped → ~60s of spinner |
| Pi | `auto_retry_start` | dropped |
| Cline | `status-notice` (`provider_error_retry`) | dropped |
| Grok Build | none until SDK 1.6 (`onConnectionStateChange` since) | a run that **returned** `status: 'error'` was reported as success: an empty, unexplained answer |
| OpenCode | `session.status: retry` (OpenCode 1); `session.retry.scheduled` (OpenCode 2) | dropped; a dead server left the SSE client reconnecting forever |

Claude, Copilot and Pi already fail fast on a long `retry-after`; OpenCode and
Qwen wait it out.

**Fix — one shape, one vocabulary, one watchdog** (adapter-contract §2.3a):

- `EngineStatusEvent` (`engine_status`) in the unified types; every adapter maps
  its native signal with `engineRetryStatus(...)`. Labels, give-up rules and
  the rendered line live in `shared/utils/engine-status.ts` — adapters pass raw
  facts, never wording.
- The stream manager keeps the status on the stream, clears it on the next
  output, and derives **silence** itself (`isEngineSilent`: 45s of nothing
  while no tool, question or background work is pending). Both travel through
  presence and render in `LoadingIndicator.svelte`.
- OpenCode and Qwen end the turn on a retry that cannot help
  (`retryGiveUpMessage`: exhausted quota, or a delay past 60s) and stop the
  SDK session. Codex reconnect notices are statuses, not errors. Grok Build's error
  status throws. An OpenCode event stream that ends before the turn did is an
  error.
- Memory: OpenCode `generateStructured` calls `sessions.generate` on a throwaway
  session (one model call, nothing stored, session removed after) and aborts it
  on any early exit; a provider limit pauses **all** memory model calls globally
  (`backend/memory/model-pause.ts`, 10 min doubling to 60), and the queued entry
  keeps its attempts.

**Rule.** "The SDK handles retries" is not a reason to say nothing. Capture how
each SDK announces a retry (stub provider + throwaway script, not the `.d.ts` —
Copilot's event is not even in its typed union), and treat any background
caller of a user's model as competing for the same quota.
