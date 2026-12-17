[← Engine adapter guide](../README.md)

## 4. WebSocket routes

All handlers use `createRouter()` (Elysia + ws-server). Routers are merged
in `backend/ws/index.ts`. Four groups are relevant for engines:

| Group                           | Path                                | Purpose                                    |
|---------------------------------|-------------------------------------|--------------------------------------------|
| `engine:claude-*`               | `backend/ws/engine/claude/`         | Status + Claude account CRUD               |
| `engine:opencode-*`             | `backend/ws/engine/opencode/`       | Status + provider/account CRUD + restart   |
| `engine:copilot-*`              | `backend/ws/engine/copilot/`        | Status + Copilot account CRUD              |
| `stack:*`                       | `backend/ws/stack/`                 | Detect/install binaries                    |
| `models:list`, `chat:stream`    | `backend/ws/settings/crud.ts`, `backend/ws/chat/stream.ts` | Model fetch + stream start |

### 4.1 Claude — `engine:claude-*`

`backend/ws/engine/claude/index.ts` merges two sub-handlers:

| Event                                       | Mode    | Purpose                                       |
|---------------------------------------------|---------|-----------------------------------------------|
| `engine:claude-status`                      | `.http` | `{ installed, version, activeAccount, accountsCount, backendOS }` |
| `engine:claude-accounts-list`               | `.http` | List Claude accounts                          |
| `engine:claude-accounts-switch`             | `.http` | Set active; calls `resetEnvironment()` so a new token is picked up on the next stream |
| `engine:claude-accounts-delete`             | `.http` |                                               |
| `engine:claude-accounts-rename`             | `.http` |                                               |
| `engine:claude-account-setup-start`         | `.on`   | Spawn PTY `claude setup-token` (state machine `waiting-url → waiting-token → done`) |
| `engine:claude-account-setup-submit`        | `.on`   | Send the auth code to the PTY                 |
| `engine:claude-account-setup-cancel`        | `.on`   |                                               |
| `engine:claude-account-setup-url` (emit)    |         | OAuth URL detected in PTY output              |
| `engine:claude-account-setup-complete` (emit) |       | Token success → `engineQueries.createAccount` + `resetEnvironment()` |
| `engine:claude-account-setup-error` (emit)  |         |                                               |
| `engine:claude-account-setup-pty-data` (emit) |       | Stream raw PTY (debug)                        |

The Claude setup flow needs a PTY because Anthropic's CLI is interactive.
See `backend/ws/engine/claude/accounts.ts` for the state-machine details
(one `onData` listener + one `onExit` per session, the phase tracked in a
`phase` field).

### 4.2 OpenCode — `engine:opencode-*`

`backend/ws/engine/opencode/index.ts` merges:

| Event                                       | Purpose                                       |
|---------------------------------------------|-----------------------------------------------|
| `engine:opencode-status`                    | `{ installed, version, backendOS }`           |
| `engine:opencode-providers-list`            | List `engine_providers WHERE engine_type='opencode'` + accounts |
| `engine:opencode-provider-add`              | Create provider + first account (auto-active) |
| `engine:opencode-provider-remove`           | Cascades to accounts                          |
| `engine:opencode-provider-toggle`           | Flip `is_enabled`                             |
| `engine:opencode-provider-update-options`   | Update JSON options (handler validates JSON)  |
| `engine:opencode-account-add`               | Add an account to a provider                  |
| `engine:opencode-account-switch`            |                                               |
| `engine:opencode-account-delete`            |                                               |
| `engine:opencode-account-rename`            |                                               |
| `engine:opencode-models-dev-list`           | Cached catalog (auto-fetches if absent)       |
| `engine:opencode-models-dev-fetch`          | Force refetch                                 |

There is no restart route. OpenCode 2 runs in process and reloads its
`opencode.json` the moment it changes, so a provider or account change is
applied by rewriting that file (`backend/engine/hot-reload.ts`, driven by the
engine config revision) and announced with `engine:config-changed`, on which
the client refetches the model list. The "Restart Server" button and its
`engine:opencode-server-restart` route belonged to OpenCode 1, whose
`opencode serve` process froze its config at boot.

**When a new engine needs a config change applied:** if it caches credentials
beyond one turn, key that cache on the engine config revision
(`getEngineConfigRevision()`) or rebuild it from `onEngineConfigChanged` — never
ask the user to restart anything. Engines that spawn a **fresh subprocess per
turn** (Codex's `codex exec`, Claude's per-turn `query()`) re-read the
credential every turn; for shared-CLI-dotfile engines like Codex the analog is
the auth-blob swap (§10.13), performed inside `accounts-switch`.

### 4.3 Copilot — `engine:copilot-*`

`backend/ws/engine/copilot/index.ts` merges:

| Event                                | Purpose                                       |
|--------------------------------------|-----------------------------------------------|
| `engine:copilot-status`              | `{ installed, version, activeAccount, accountsCount, backendOS }` |
| `engine:copilot-accounts-list`       | List Copilot accounts                         |
| `engine:copilot-accounts-add`        | Add account by submitting a GitHub PAT        |
| `engine:copilot-accounts-switch`     | Set active                                    |
| `engine:copilot-accounts-delete`     |                                               |
| `engine:copilot-accounts-rename`     |                                               |

The Copilot setup flow does not need a PTY — the user pastes a GitHub
Personal Access Token in the UI (Copilot Requests + read:user scope), and
the handler stores it via `engineQueries.createAccount`. No re-auth dance.

Account add / remove / switch bumps the engine config revision, which
retires the cached `CopilotClient` so the next stream starts one on the
current active account. A chat that picks another account needs no restart
at all: each session carries its own token (`CreateSessionOptions.github.token`) —
see `lessons-learned.md` §10.9.

### 4.4 Stack — `stack:*`

Surfaced in Settings as the **Stack** panel. `backend/ws/stack/`:

| Event                              | Purpose                                     |
|------------------------------------|---------------------------------------------|
| `stack:status`              | Detect a single tool: `{ status, recipe, activeSession }` |
| `stack:status-all`          | Hardcoded list `['git','claude','opencode','copilot','codex','qwen','pi','cline','grok-build','chrome']` (host tools + on-demand engine SDKs) |
| `stack:install-start`       | Spawn the recipe via `install-runner`       |
| `stack:install-cancel`      |                                             |
| `stack:install-session`     | Snapshot session (for re-attach)            |
| `stack:install-started` (emit)  | Session begun                           |
| `stack:install-stream` (emit)   | Per-line stdout/stderr                  |
| `stack:install-finished` (emit) | exit code + final status                |

### 4.5 `models:list` (in `backend/ws/settings/crud.ts`)

```ts
.http('models:list', { data: { engine } }, async ({ data }) => {
  const engine = await initializeEngine(data.engine);
  const models = await engine.getAvailableModels();
  registerModels(data.engine, models);
  return models;
})
```

The handler is **uniform across engines** — no per-engine short-circuits.
Every engine flows through `initializeEngine` → `engine.getAvailableModels()`
→ `registerModels(...)` so the shared in-memory `modelRegistry` is always
populated regardless of whether the catalog is static or dynamic.

> **Why uniform.** The previous version hard-coded `if (engine === 'claude-code') return CLAUDE_CODE_MODELS`
> for static engines. That short-circuit bypassed `registerModels()`, so the
> backend registry stayed empty for static engines and the frontend's
> `getByEngine('claude-code')` returned nothing — the symptom that motivated
> this whole standardization. Don't reintroduce the special case; if a static
> engine's `getAvailableModels()` is too expensive to call repeatedly, cache
> inside the adapter (`CLAUDE_CODE_MODELS` is already a module-level const,
> so the call is free).

Each engine owns its model catalog in `backend/engine/adapters/<engine>/models.ts`:

| Engine        | Catalog kind | Source                                              |
|---------------|--------------|-----------------------------------------------------|
| `claude-code` | static       | hardcoded `CLAUDE_CODE_MODELS` array                |
| `codex`       | static       | hardcoded `CODEX_MODELS` array                      |
| `copilot`     | dynamic      | `client.listModels()` via `fetchCopilotModels`      |
| `opencode`    | dynamic      | host `model.list` (live, refreshed by OpenCode) via `fetchOpenCodeModels` |
| `qwen`        | dynamic      | OpenAI-compatible `/models` via `fetchQwenModels`   |
| `pi`          | dynamic      | pi-ai runtime catalog via `fetchPiModels`           |
| `cline`       | dynamic      | `Llms.getModelsForProvider()` per stored account, via `fetchClineModels` |
| `grok-build`      | dynamic      | `Cursor.models.list()` via `fetchGrokBuildModels` (falls back to `GROK_BUILD_FALLBACK_MODEL_IDS`) |

Failure-mode contract (dynamic engines): return `EngineModel[]` — never
`null`, never a stale or curated stand-in (see §2.6). Either use `[]` as the
failure sentinel so the picker renders empty (`fetchQwenModels`), or throw
with the reason so the picker shows it with a Retry button
(`fetchOpenCodeModels`, which first waits out the catalog's asynchronous load).
New dynamic fetchers must do one of the two.

`models.ts` is also where a model advertises its reasoning knob
(`capabilities.reasoningControl` — §2.4a). Dynamic catalogs derive the level
list from the SDK payload (Copilot's `supportedReasoningEfforts`, Pi's
`getSupportedThinkingLevels`, Grok Build's model parameters); static catalogs
attach a shared constant. Because the registry is what `resolveGenerationTarget`
reads, `registerModels(...)` here is also what keeps one-shot
`generateStructured` calls from having to re-fetch a catalog.

### 4.6 Engine-specific config (presets — multi-provider / multi-region)

Anything else an engine needs that the frontend has to render — provider
choice, region selection, BYOK templates — also lives with the adapter
rather than `shared/constants/engines.ts`. The canonical filename is
`presets.ts` (see §2.6). Two adapters use this slot:

- **Qwen** (`backend/engine/adapters/qwen/presets.ts`) — `QWEN_PROVIDER_PRESETS`
  array (DashScope CN/INTL, OpenRouter, Fireworks), `DEFAULT_QWEN_PRESET`,
  `getQwenPreset(id)`. Static, hardcoded.
- **OpenCode** (`backend/engine/adapters/opencode/presets.ts`) — the
  models.dev provider catalog: `fetchAndCacheModelsDevCatalog()` +
  `getCachedModelsDevCatalog()`. Dynamic (fetched + cached in `settings`).

The wire-format types (`QwenProviderPresetId`, `QwenProviderPreset`,
`ModelsDevProvider`) live in `shared/types/unified/engine.ts` (or are
re-exported there) so the frontend stays typed without importing from
`$backend`.

Each adapter that has a `presets.ts` ships a thin WS router exposing it:

| Engine    | WS event                                 | Frontend store                                    |
|-----------|------------------------------------------|---------------------------------------------------|
| `qwen`    | `engine:qwen-presets-list`               | `qwenPresetsStore` (`frontend/stores/features/qwen-presets.svelte.ts`) |
| `opencode`| `engine:opencode-models-dev-list` (+ `…-fetch` to refresh) | `opencodeProvidersStore.catalog` (`frontend/stores/features/opencode-providers.svelte.ts`) |

The rule: **frontend never imports `$backend` directly**. Runtime values
the frontend needs (model lists, presets, …) flow through WS endpoints;
types flow through `$shared`.

### 4.7 `chat:stream` — the streaming entry point

`backend/ws/chat/stream.ts` accepts:

```ts
{
  sessionId: string,
  chatSessionId: string,
  projectPath: string,
  prompt: UserMessage,
  engine: { type, provider, model: { id, name }, account: { id, name } },
  sender: { id, name },
  profileId?: number | null,        // null = explicit none; absent = project default
  reasoningEffort?: string | null   // native level token; null/absent = engine default
}
```

The handler calls `streamManager.startStream(...)`, which then:
1. Awaits `initializeProjectEngine(projectId, engine.type)`, which loads that
   engine's adapter on first use (§10.24) — no other engine is touched
2. Persists the per-session choices that outlive the turn — engine, model,
   account, `profile_id`, `reasoning_effort` — onto the `chat_sessions` row
   (`sessionQueries.updateReasoning`, migration `065`). `undefined` leaves the
   stored value untouched; `null` clears it.
3. Calls `engine.streamQuery({ projectPath, prompt, providerSlug, modelId, reasoningEffort, accountId, mcpContext, ... })`
4. Iterates over `EngineOutput` and emits each one to the chat session room
   via `ws.emit.chatSession(...)`.

The turn's reasoning level is also stamped onto `MessageEngine.reasoningEffort`
by `enrichMessageEngine`, so it shows up in the Raw Message view. It is omitted
(not `null`) when the engine exposes no knob.

#### Collaborative per-session sync events

Choosing a model, account, profile, or reasoning level is a **run choice**, not
an admin mutation — so each one has a matching broadcast-and-persist event that
any session member may send. They are structurally identical; copy the nearest
one when adding a fifth.

| Event                  | Persists to                        |
|------------------------|------------------------------------|
| `chat:model-sync`      | `chat_sessions` engine/model/account |
| `chat:profile-sync`    | `chat_sessions.profile_id`         |
| `chat:reasoning-sync`  | `chat_sessions.reasoning_effort`   |

Each handler calls `requireSessionAccess(conn, chatSessionId)`, writes through
`sessionQueries`, then re-emits to the room via `ws.emit.chatSession(...)`.
Every one of these must be declared in **both** the `.on(...)` block and the
`.emit(...)` schema block at the bottom of `backend/ws/chat/stream.ts` — an
event that is only `.on`'d is received but never broadcast.

Two consequences worth internalising:

- **These persist at *selection* time, not on send.** `chat:model-sync` writes
  `updateEngineModel` the moment anyone picks an engine, which is why
  `chat_sessions.engine` is a trustworthy "currently selected engine" — and
  equally why it is the *wrong* source for "which engine produced this
  message" (read `engine.type` per message instead; see §10.23).
- **The sender ignores its own echo**, so a local pick never comes back through
  the listener. Whatever the remote listener does to
  `sessionState.currentSession`, the local path must do too, or the init
  `$effect` restores the pre-pick values the next time that object is replaced.
  See frontend-and-chat §6.2.

---

