[← Engine adapter guide](../README.md)

## 11. Quick reference table

| Need                                        | File                                                      |
|---------------------------------------------|-----------------------------------------------------------|
| Lazy + concurrency-safe init                | `claude/environment.ts::setupEnvironmentOnce`, `opencode/host.ts::ensureHost` |
| Per-account credential override (env-var SDK) | `claude/environment.ts::getEngineEnv(accountId)`        |
| Per-account credential override (constructor SDK) | `copilot/stream.ts::initialize(accountId)` + dispose+reinit in `streamQuery` |
| In-process host + live config file          | `opencode/host.ts` (`ensureHost`, `syncHostConfig`), `opencode/config.ts::buildHostConfig` |
| Stateful per-stream converter               | `claude/message-converter.ts::createSdkMessageConverter`  |
| Split one SDK message → N `EngineOutput`    | `opencode/turn.ts::OpenCodeTurn` (fine-grained events → turn), `copilot/message-converter.ts::convertAssistantMessage` |
| Buffer until usage event arrives            | `copilot/message-converter.ts::flushPending` + `captureUsage` |
| Accumulate per-chunk delta stream → 1 msg   | `grok-build/message-converter.ts` (`appendText`/`appendReasoning`/`flushAll` — deltas, not snapshots; see §10.20-A) |
| Unwrap a wrapper tool (MCP + custom tools)  | `grok-build/message-converter.ts::canonicalGrokBuildTool`/`grokBuildToolInput` (`mcp` wrapper → `mcp__server__tool` / AskUserQuestion; §10.20-C) |
| Interactive tool args from `execute`, not stream | `grok-build/ask-question-tool.ts` (`emit`) + `grok-build/message-converter.ts::emitAskUserQuestion` (push queue; §10.20-D) |
| Sub-agent streamed live via delta taskUpdate | `grok-build/stream.ts` (`onDelta` `tool-call-delta.taskUpdate`) + `grok-build/message-converter.ts::emitSubagentActivity`/`replaySubagent` (§10.20-E) |
| Freeze mutable tool args before persist     | `grok-build/message-converter.ts::cloneArgs` (`structuredClone`; §10.20-H) |
| Usage backfill (once-per-turn engines)      | `backend/chat/stream-manager.ts::backfillUsageForStream` (Codex + Grok Build; §10.20-I) |
| Context window unknown → "?" not 100%       | `frontend/utils/context-manager.ts` (`unknown`) + `frontend/components/chat/widgets/ContextIndicator.svelte` (§10.20-J) |
| Reasoning stream lifecycle                  | `opencode/turn.ts::flushReasoning`, `copilot/message-converter.ts::convertReasoningDelta` |
| Per-stream state on a shared instance       | `adapters/run-registry.ts::EngineRuns` (+ each adapter's `XxxRun`; §10.26) |
| Cancel exactly one chat's stream            | `adapters/run-registry.ts::select` → `stream.ts::stopRuns`; stream-manager passes `streamState.abortController` |
| Cancel-before-RPC ordering                  | `opencode/stream.ts::stopRuns`, `claude/stream.ts::stopRuns`, `copilot/stream.ts::stopRuns`  |
| Fork session (native vs. on-disk vs. in-memory) | `claude/stream.ts` + `qwen/stream.ts` (`forkSession: true`), `opencode/stream.ts` (`host.sessions.fork`), `copilot/stream.ts` (`client.rpc.sessions.fork`), `codex/session-fork.ts` (copy disk state), `pi/session-fork.ts` (`SessionManager.forkFrom`), `cline/stream.ts` (**session-less** — fresh id per turn + in-memory copy-on-branch; see §10.10) |
| Sub-agent (`Task`/`Agent`) routing          | `claude/message-converter.ts` (`parent_tool_use_id`), `opencode/turn.ts` (child session → `subagent` call via `session.tool.progress`), `copilot/message-converter.ts::resolveParentToolUseId` + `agentParentMap`; **synthesized** `Agent` tool for bare-loop SDKs in `cline/agent-tool.ts` + `pi/agent-tool.ts` (see §10.15) |
| File-backed Workflow activity (event-driven) | `claude/workflow-transcript.ts` (filesystem watchers, byte offsets, terminal status) + `claude/stream.ts::EventQueue` merge; no interval polling (§10.15) |
| Keep parent-tool children out of root placeholders | `frontend/services/chat/chat.service.ts::handleMessageEvent` (`!message.parent?.toolUseId`) + `frontend/utils/chat/message-grouper.ts` (`subAgentMap`); frontend-and-chat §6.5 |
| AskUserQuestion event + lookup fallback     | `opencode/stream.ts::resolveUserAnswer` (form reply), `claude/stream.ts::canUseTool` |
| MCP servers exposed over HTTP (single source) | `backend/mcp/internal/remote-server.ts`, `backend/mcp/internal/config.ts::getOpenCodeMcpConfig` (and future `getXxxMcpConfig`) |
| Materialize an artifact per engine (matrix)  | `backend/artifacts/matrix.ts::resolveArtifact`, generic writer `backend/artifacts/sync.ts`, scanner `backend/artifacts/detect.ts` (see §8.2) |
| Per-stream artifact sync (Subagents/Instructions + legacy Command cleanup) | `backend/engine/artifact-sync.ts::syncEngineArtifacts` + `buildArtifactsPromptContext` — called from each `stream.ts` after `syncSkills` (see §8.3) |
| `/slash` skill expansion (all engines) | `backend/skills/invoke.ts::expandSlashInvocation`, applied in `backend/chat/stream-manager.ts` (see §8.6) |
| Profile scoping (narrow active artifacts)   | `backend/profiles/service.ts::resolveActiveProfileId` + `artifactFilter` (see §8.4) |
| Permission enforcement (runtime check)       | `backend/permissions/service.ts::resolvePermissionsFromDb` + `isToolAllowed` (see §8.4); Claude wires it into a `PreToolUse` hook in `claude/stream.ts` |
| Auth-blob swap into shared CLI dotfile      | Pattern only (no implementation yet); see §3.3 callout + §10.13 |
| Config changes without a restart            | `backend/engine/config-revision.ts` (revision), `backend/engine/hot-reload.ts` (applies it; OpenCode rewrites `opencode.json`) |
| `generateStructured` (no tools, JSON)       | `claude/stream.ts::generateStructured` (native `outputFormat`), `codex/stream.ts::generateStructured` (native `outputSchema`), `grok-build/stream.ts::generateStructured` (native `outputSchema` on Claude/GPT/Grok models, prompt-only re-run otherwise); `opencode` / `copilot` / `qwen` / `pi` / `cline` are prompt-engineered via `backend/engine/structured-helpers.ts` (`buildJsonPrompt` + `extractJson`). See §10.16 for the strict-schema + part-fallback gotchas. |
| Resolve provider/account for a one-shot call | `backend/engine/resolve-model.ts::resolveGenerationTarget` — catalog is truth, caller's `providerSlug` is a hint (§10.16 point 3) |
| Tolerant JSON extraction (fences, trailing prose, raw newlines) | `backend/engine/structured-helpers.ts::extractJson` + `structured-helpers.test.ts` |
| Keep engine/provider/model from drifting apart | `frontend/stores/features/model-jobs.svelte.ts` (`saveJobModel` writes them together, `resolveJobModel` reads them) |
| Reasoning-effort levels a model offers      | `EngineModel.capabilities.reasoningControl` built in `<engine>/models.ts` via `toReasoningOptions` (`shared/constants/engines.ts`); §2.4a |
| Apply the chosen reasoning level to the SDK | `claude/stream.ts` (`thinking` + `effort`), `codex/stream.ts` (`modelReasoningEffort`), `copilot/stream.ts` (`reasoningEffort`), `pi/stream.ts` (`thinkingLevel` + `clampThinkingLevel`), `grok-build/stream.ts::buildGrokBuildModelSelection` (`params[]`), `qwen/stream.ts` (`effort`); §10.22 |
| Per-session reasoning persistence + collab sync | `chat_sessions.reasoning_effort` (migration `065`), `sessionQueries.updateReasoning`, `chat:reasoning-sync` in `backend/ws/chat/stream.ts` |
| Switch engine mid-session (carry the conversation) | `backend/chat/engine-handoff.ts::buildEngineHandoff` + `resolveBranchEngine`, wired in `backend/chat/stream-manager.ts` (suppress `resume`, prepend to the engine prompt only); frontend-and-chat §6.2a |
| Is this SDK session id mine? (engine-aware resume) | `resolveBranchEngine` (backend, authoritative) + the `engine.type` guard in `frontend/services/chat/chat.service.ts`; also `backend/ws/snapshot/restore.ts` when restoring into another engine's region |
| Which attachments go to an engine inline | `shared/utils/attachment-delivery.ts::deliversInline` — what the adapter (OpenCode: the AI SDK package, `EngineModel.transport`) carries × `EngineModel.modalities.input` — minus what the engine refused at runtime (`backend/chat/attachments.ts::rememberRefused`); everything else is saved and named by path |
| Collab sync of engine/model/account/profile   | `chat:model-sync` / `chat:account-sync` / `chat:profile-sync` in `backend/ws/chat/stream.ts`; local picks must ALSO mirror onto `sessionState.currentSession` (frontend-and-chat §6.2) |
| Error normalisation                         | `claude/error-handler.ts`, `copilot/error-handler.ts`, `opencode/error-handler.ts`, `qwen/error-handler.ts`, `codex/error-handler.ts` |
| DB provider/account access                  | `backend/database/queries/engine-queries.ts`              |
| Host-tool + engine-SDK install recipes      | `backend/engine/install-recipes.ts`                       |
| On-demand engine-SDK loader (managed dir)   | `backend/engine/sdk-loader.ts` (`getStackEnginesDir`, `loadEngineSdk`) |
| Register a new engine with the registry     | `backend/engine/index.ts::ENGINE_LOADERS` — one dynamic `import()` per engine, never a static one (§10.24) |
| Engine instance that must already exist     | `backend/engine/index.ts::findProjectEngine` (sync, `undefined` when absent; cancel + answer routing) |
| Pre-stream readiness → "Open Install" button  | `backend/engine/engine-setup.ts::checkEngineSetup` (probes `ENGINE_SDK`) + `frontend/components/chat/formatters/ErrorMessage.svelte` |
| Guard: no devDependency reaches shipped code | `eslint.config.js` (restricted list derived from `package.json`) + `backend/shipped-runtime-imports.test.ts` (catches the `await import()` ESLint cannot see) |
| Guard: boot loads no adapter; loaders wired right | `backend/engine/index.test.ts` |
| Guard: every engine SDK declared + pinned exact | `backend/engine/install-recipes.test.ts` (also cross-checks `ENGINE_SDK` against `ENGINE_PACKAGES`) |
| Streaming install logs                      | `backend/engine/install-runner.ts`                        |
| Fresh-install default engine (auto OpenCode)| `backend/engine/bootstrap-default-engine.ts::ensureDefaultEngineInstalled`, called from `backend/bootstrap.ts::bootstrapAfterDbInit` (startup **and** Clear All Data); §7.8 |
| Engine + host-tool brand icons (SSOT)       | `shared/constants/tool-icons.ts::TOOL_ICONS` (referenced by `ENGINES` and the Stack cards) |
| Frontend account/provider stores            | `frontend/stores/features/{claude-accounts,copilot-accounts,opencode-providers}.svelte.ts` |
| Frontend chat-model state                   | `frontend/stores/ui/chat-model.svelte.ts`                 |
| Settings UI (Engines)                       | `frontend/components/settings/engines/AIEnginesSettings.svelte` (shell + grid) + `engines/panels/*Panel.svelte` (one per engine) |
| Settings UI (Stack)                         | `frontend/components/settings/stack/{StackSettings,ToolInstallCard}.svelte` |
| Chat picker (engine + model + account + reasoning) | `frontend/components/chat/input/components/EngineModelPicker.svelte` |
| Settings → Models (catalog + per-model reasoning defaults) | `frontend/components/settings/model/EngineModelPicker.svelte` (mounted by `AssistantSettings` / `GitSettings` / `ArtifactsSettings`); `setReasoningDefault` in `frontend/stores/features/settings.svelte.ts` |
| Chat send → backend                         | `frontend/services/chat/chat.service.ts` (`ws.emit('chat:stream', …)`), `backend/ws/chat/stream.ts` |
| Stream-manager (`EngineOutput` routing)     | `backend/chat/stream-manager.ts`                          |
| Retry / silence status (all engines)        | build: `shared/utils/engine-status.ts::engineRetryStatus` (+ `retryGiveUpMessage`); route + silence watchdog: `stream-manager.ts::trackEngineActivity` / `isEngineSilent`; publish: `backend/project/status-manager.ts` (presence `engineStatus`); render: `frontend/components/chat/input/components/LoadingIndicator.svelte`; per-engine mapping pinned in `adapters/engine-status.test.ts` (§2.3a) |

When in doubt: **mirror** the existing adapters and let `EngineOutput`
remain the only contract that crosses the adapter boundary.
