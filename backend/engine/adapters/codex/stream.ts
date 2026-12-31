/**
 * Codex Engine Adapter
 *
 * Wraps `@openai/codex-sdk` into the AIEngine interface. The SDK manages a
 * subprocess (`codex exec`) per turn — we only own the per-project `Codex`
 * instance, the `Thread` lifecycle, and an `AbortController` for cancellation.
 *
 * Auth: dual mode (API key + ChatGPT browser OAuth). See ./auth.ts and
 * backend/engine/README.md §10.13 for the auth-blob swap pattern.
 *
 * MCP: reuses the existing remote MCP HTTP server at /mcp via
 * getCodexMcpConfig() in backend/mcp/config.ts. No new MCP infrastructure.
 *
 * TODO(codex-sdk): AskUserQuestion is currently UNSUPPORTED for Codex. The
 * upstream `@openai/codex-sdk` exposes no callback hook (no `canUseTool`
 * equivalent, no permission/elicitation events on the stream). Once the SDK
 * surfaces a native interactive-question primitive, implement
 * `resolveUserAnswer` on this adapter and route `chat:ask-user-answer` from
 * `backend/ws/chat/stream.ts` to it — same pattern as Claude/OpenCode.
 */

import type { Codex, CodexOptions, Thread, ThreadOptions, Input as CodexInput } from '@openai/codex-sdk';
import { loadEngineSdk } from '$backend/engine/sdk-loader';
import type { EngineOutput, EngineModel, UserMessage } from '$shared/types/unified';
import type { AIEngine, EngineQueryOptions, StructuredGenerationOptions, SteerDelivery } from '../../types';
import { extractJson, emptyGenerationError } from '../../structured-helpers';
import { engineQueries } from '$backend/database/queries/engine-queries';
import { resolveOsPath } from '$backend/utils/paths';
import { resolveEngineCli } from '$backend/engine/engine-cli';
import { getCleanSpawnEnv } from '$backend/utils/index.js';
import { getCodexMcpConfig, getTrustedProjectServers } from '../../../mcp';
import { EngineRuns } from '../run-registry';
import { RunInbox, restartingRuns } from '../steering';
import { artifactFilter } from '$backend/profiles';
import { syncSkills, codexSkillOverrides } from '$backend/skills';
import { syncEngineArtifacts, buildArtifactsPromptContext } from '$backend/engine/artifact-sync';
import { resolveProjectBridge } from '$backend/artifacts/project';
import { CODEX_CONTEXT_WINDOW_REQUEST, CODEX_MODELS, resolveCodexEffort } from './models';
import { debug } from '$shared/utils/logger';
import { handleStreamError, buildTurnError } from './error-handler';
import {
	createCodexState,
	convertThreadStarted,
	convertTurnStarted,
	convertItemStarted,
	convertItemUpdated,
	convertItemCompleted,
	convertTurnCompleted,
	convertReconnectNotice,
	buildResultEvent,
	closeOpenCommands,
} from './message-converter';
import {
	parseCodexCredential,
	applyAccountAuth,
	snapshotAuthJsonToActiveAccount,
	getCodexHomeDir,
} from './credential';
import { forkCodexSessionState, sessionStateExists } from './session-fork';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';

/** One stream in flight on this instance. */
interface CodexRun {
	/** Identity of the run — the controller the caller passed to streamQuery. */
	controller: AbortController;
	thread: Thread | null;
	/** Messages sent mid-turn (see steer). */
	inbox: RunInbox;
}

/**
 * A stable key for an identity environment, so "same identity?" is a string
 * compare rather than a deep object compare. Sorted because the builder's key
 * order is an implementation detail, not a difference.
 */
function gitIdentityKey(env: Record<string, string>): string {
	const keys = Object.keys(env).sort();
	if (keys.length === 0) return '';
	return keys.map((k) => `${k}=${env[k]}`).join('\u0000');
}

export class CodexEngine implements AIEngine {
	readonly name = 'codex' as const;

	private _isInitialized = false;
	private codex: Codex | null = null;
	/**
	 * Every stream in flight, keyed by the AbortController its caller passed to
	 * streamQuery. One instance serves all chat sessions of a project, so the
	 * thread and controller of a stream belong to the run, not the instance — a
	 * field would hold only the most recent one and cancelling any chat would
	 * abort another chat's turn.
	 */
	private runs = new EngineRuns<CodexRun>();
	/** Account ID currently baked into `this.codex`. Same trade-off as Copilot. */
	private currentAccountId: number | null = null;
	/**
	 * Profile connector-filter signature baked into `this.codex`. Codex takes its
	 * MCP set at construction, so scoping connectors to a Profile means rebuilding
	 * the client when the filter changes (same trade-off as an account switch).
	 * `'*'` = unfiltered (no profile constraint). `null` = not initialized.
	 */
	private currentMcpFilterKey: string | null = null;
	/**
	 * Project baked into `this.codex`'s MCP bridge URL.
	 *
	 * Codex takes its MCP set at construction, so the URL — and with it the
	 * identity the bridge binds tool calls to — is fixed for the life of the
	 * client. An instance serves exactly one project (see the per-project engine
	 * cache in `backend/engine/index.ts`), so the project is a safe thing to bake;
	 * the chat session is not, because the same client serves all of them.
	 * `null` = built without a project, which a later stream re-initialises.
	 */
	private currentProjectId: string | null = null;
	/**
	 * The options `this.codex` was built with. A turn that has to switch skills
	 * off gets its own client from these plus its `skills.config` — see
	 * {@link clientForTurn}.
	 */
	private codexOptions: CodexOptions | null = null;
	private CodexClass: (new (options: CodexOptions) => Codex) | null = null;
	/**
	 * Project for the client `initialize()` is about to build. Carried in a field
	 * rather than an argument because `initialize` is part of the `AIEngine`
	 * interface and adding a parameter to the implementation would stop it
	 * satisfying that type.
	 */
	private pendingProjectId: string | null = null;
	/**
	 * Git identity baked into the current client, as a comparable key.
	 *
	 * The SDK takes `env` at construction and does not re-read it, so the
	 * identity is part of what the client IS — exactly like the account and the
	 * MCP set. Stored as a stable string so a turn can ask "is this still the
	 * right client" without deep-comparing the environment.
	 */
	private currentGitIdentityKey: string | null = null;
	/** Identity for the client `initialize()` is about to build. */
	private pendingGitIdentityEnv: Record<string, string> = {};

	get isInitialized(): boolean {
		return this._isInitialized;
	}

	get isActive(): boolean {
		return this.runs.isActive;
	}

	/**
	 * Identity of the MCP set baked into the client: the Profile's connector
	 * filter plus the project's approved `.agents/mcp.json` servers. Approving,
	 * revoking or editing that file changes the key, so the next turn rebuilds
	 * the client instead of serving a stale server list.
	 */
	private mcpKeyFor(mcpProfileFilter: Set<string> | undefined, projectId: string | null): string {
		const filterKey = mcpProfileFilter ? [...mcpProfileFilter].sort().join(',') : '*';
		const projectKey = getTrustedProjectServers(projectId).map(s => s.namespace).sort().join(',');
		return `${filterKey}|${projectKey}`;
	}

	async initialize(accountId?: number, mcpProfileFilter?: Set<string>): Promise<void> {
		const mcpKey = this.mcpKeyFor(mcpProfileFilter, this.pendingProjectId);
		if (this._isInitialized && (accountId == null || accountId === this.currentAccountId) && mcpKey === this.currentMcpFilterKey) {
			return;
		}

		const projectId = this.pendingProjectId;

		const account = accountId != null
			? engineQueries.getAccount(accountId)
			: engineQueries.getActiveAccountForEngine('codex');
		if (!account) {
			throw new Error('Codex is not configured. Add an OpenAI API key or sign in with ChatGPT in Settings → Agents → Codex.');
		}

		const credential = parseCodexCredential(account.credential);
		if (!credential) {
			throw new Error(`Codex account "${account.name}" has invalid credentials. Re-add it in Settings → Agents → Codex.`);
		}

		// For ChatGPT mode, ensure ~/.codex/auth.json reflects this account
		// before we construct the SDK client. For API-key mode the apiKey
		// option is passed directly; no filesystem mutation.
		applyAccountAuth(account);

		// Prefer the binary clopen manages (vendored in the SDK's platform package
		// inside the stack dir) over an older copy on the user's PATH — the SDK
		// would otherwise be pinned while the process it spawns drifts.
		const codexCli = await resolveEngineCli('codex');
		const mcpConfig = getCodexMcpConfig(mcpProfileFilter, projectId ? { projectId } : undefined);

		// Codex SDK takes config at construction. We pass `show_raw_agent_reasoning`
		// (so the SDK forwards reasoning text events), lift the context window to
		// each model's max (`CODEX_CONTEXT_WINDOW_REQUEST`), and forward the Clopen
		// MCP HTTP endpoint to the spawned subprocess. Sandbox is disabled at the
		// thread level (`sandboxMode: 'danger-full-access'`) to match the trust
		// model of every other engine in this repo — Claude bypasses permissions,
		// OpenCode auto-approves every permission event, Copilot uses `approveAll`,
		// and Qwen's `canUseTool` returns allow for everything. Codex's
		// `workspace-write` sandbox relies on platform primitives (Seatbelt on
		// macOS, Landlock on Linux) that are absent on Windows, where the CLI
		// degrades to read-only — using full-access keeps behaviour consistent.
		// The SDK does NOT inherit process.env when `env` is provided, so we
		// pass the full clean spawn env and layer CODEX_HOME on top to redirect
		// the subprocess's auth.json + sessions into Clopen's isolated dir.
		const { Codex } = await loadEngineSdk<typeof import('@openai/codex-sdk')>('codex', '@openai/codex-sdk');
		this.codexOptions = {
			apiKey: credential.kind === 'api_key' ? credential.apiKey : undefined,
			...(codexCli ? { codexPathOverride: codexCli.path } : {}),
			env: { ...getCleanSpawnEnv(), CODEX_HOME: getCodexHomeDir(), ...this.pendingGitIdentityEnv },
			config: {
				show_raw_agent_reasoning: true,
				model_context_window: CODEX_CONTEXT_WINDOW_REQUEST,
				...(Object.keys(mcpConfig).length > 0 ? { mcp_servers: mcpConfig } : {}),
			},
		};
		this.CodexClass = Codex;
		this.codex = new Codex(this.codexOptions);
		this.currentAccountId = account.id;
		this.currentMcpFilterKey = mcpKey;
		this.currentProjectId = projectId;
		this.currentGitIdentityKey = gitIdentityKey(this.pendingGitIdentityEnv);
		this._isInitialized = true;
		debug.log('engine', `Codex engine initialized (account ${account.id}, mode=${credential.kind}, mcpFilter=${mcpKey}, project=${projectId ?? 'none'})`);
	}

	async dispose(): Promise<void> {
		await this.stopRuns(this.runs.all());
		this.releaseClient();
		debug.log('engine', 'Codex engine disposed');
	}

	/**
	 * Forget the client so the next turn builds its own. Runs in flight keep
	 * the one they started with: it holds no process, only its settings.
	 */
	private releaseClient(): void {
		this.codex = null;
		this.currentAccountId = null;
		this.currentMcpFilterKey = null;
		this.codexOptions = null;
		this.CodexClass = null;
		this.currentProjectId = null;
		this.currentGitIdentityKey = null;
		this._isInitialized = false;
	}

	/**
	 * The client for one turn. Codex reads `~/.agents/skills` on its own whatever
	 * `CODEX_HOME` says, so every skill there this turn must not load is switched
	 * off with `skills.config` — and that set follows the session's Profile and
	 * the user's toggles. Building a `Codex` spawns nothing (a process starts per
	 * run), so a turn gets its own twin of the shared client instead of
	 * rebuilding it, which would stop another session's run mid-turn.
	 */
	private clientForTurn(skillOverrides: { path: string; enabled: false }[]): Codex {
		if (skillOverrides.length === 0 || !this.codexOptions || !this.CodexClass) return this.codex!;
		return new this.CodexClass({
			...this.codexOptions,
			config: { ...this.codexOptions.config, skills: { config: skillOverrides } },
		});
	}

	async getAvailableModels(): Promise<EngineModel[]> {
		// Static catalog — no CLI call needed (plan §4.7).
		return CODEX_MODELS;
	}

	async *streamQuery(options: EngineQueryOptions): AsyncGenerator<EngineOutput, void, unknown> {
		const { projectPath, prompt, resume, modelId, reasoningEffort, abortController, accountId } = options;

		// Per-model reasoning levels live in the catalog, which is derived from the
		// CLI's own preset table — see `resolveCodexEffort` for the validity rules.
		const modelReasoningEffort = resolveCodexEffort(modelId, reasoningEffort);

		// Active Profile for this stream — scopes the materialized artifact set AND
		// (below) the MCP connector set baked into the Codex client.
		const profileId = options.mcpContext?.profileId;
		await syncSkills('codex', profileId);
		await syncEngineArtifacts('codex', profileId);

		// Per-stream account/profile override — the SDK bakes both the apiKey and the
		// MCP set at construction, so a change in either requires re-creating the
		// client. The connector filter narrows MCP to the Profile's set (like Claude/
		// Qwen/Copilot do per stream); `undefined` = unfiltered → no change for the
		// common no-profile path.
		const mcpProfileFilter = artifactFilter(profileId, 'mcp') ?? undefined;
		const mcpKey = this.mcpKeyFor(mcpProfileFilter, options.mcpContext?.projectId ?? null);
		const accountChanged = this._isInitialized && accountId != null && accountId !== this.currentAccountId;
		const mcpChanged = this._isInitialized && mcpKey !== this.currentMcpFilterKey;
		// A client built without a project (the bare `initialize()` the engine
		// registry does) addresses the bridge anonymously, and its tool calls fall
		// back to whichever stream started last — the way an agent in one project
		// ended up opening tabs in another.
		const streamProjectId = options.mcpContext?.projectId ?? null;
		const projectChanged = this._isInitialized && streamProjectId !== null && streamProjectId !== this.currentProjectId;
		// One client serves every turn, so a turn requested by a different user —
		// or in a project bound to a different identity — must not inherit the
		// previous requester's git identity. Re-creating the client is the only
		// way to change an env the SDK already baked.
		const streamGitIdentityEnv = options.gitIdentityEnv ?? {};
		const identityChanged =
			this._isInitialized && gitIdentityKey(streamGitIdentityEnv) !== this.currentGitIdentityKey;
		if (accountChanged || mcpChanged || projectChanged || identityChanged) {
			debug.log('engine', `Codex re-initialising (accountChanged=${accountChanged}, mcpChanged=${mcpChanged}, projectChanged=${projectChanged}, identityChanged=${identityChanged})`);
			// Other chats of this project may be mid-turn on this instance, and
			// another Profile or identity here is no reason to stop them. Another
			// account is: every run shares one auth.json, and a run still going
			// would have its refreshed token saved to the wrong account.
			if (accountChanged) await this.dispose();
			else this.releaseClient();
		}
		this.pendingProjectId = streamProjectId;
		this.pendingGitIdentityEnv = streamGitIdentityEnv;
		if (!this._isInitialized || !this.codex) {
			await this.initialize(accountId, mcpProfileFilter);
		}
		if (!this.codex) {
			throw new Error('Codex client unavailable.');
		}

		// Refresh auth.json for the active account every turn (cheap idempotent
		// op — only writes when the file content drifts from the stored blob).
		const activeAccount = accountId != null
			? engineQueries.getAccount(accountId)
			: engineQueries.getActiveAccountForEngine('codex');
		if (activeAccount) {
			applyAccountAuth(activeAccount);
		}

		const controller = abortController || new AbortController();
		const run: CodexRun = { controller, thread: null, inbox: new RunInbox() };
		this.runs.add(run);

		const resolvedProjectPath = resolveOsPath(projectPath);
		const state = createCodexState('', modelId);

		const codex = this.clientForTurn(codexSkillOverrides(profileId));
		const threadOptions: ThreadOptions = {
			model: modelId,
			workingDirectory: resolvedProjectPath,
			skipGitRepoCheck: true,
			sandboxMode: 'danger-full-access',
			approvalPolicy: 'never',
			modelReasoningEffort,
			webSearchMode: 'cached',
			webSearchEnabled: true,
		};

		try {
			let thread: Thread;

			if (resume) {
				// Fork-by-copy on EVERY resume — same semantics as Copilot
				// (README §10.10 sharp edge: never gate on options.forkSession).
				let resumeId = resume;
				if (sessionStateExists(resume)) {
					const forkId = crypto.randomUUID();
					if (forkCodexSessionState(resume, forkId)) {
						resumeId = forkId;
					}
				}
				try {
					thread = codex.resumeThread(resumeId, threadOptions);
					debug.log('engine', `Codex resumed thread: ${resumeId}${resumeId === resume ? '' : ` (forked from ${resume})`}`);
				} catch (error) {
					debug.warn('engine', `Failed to resume Codex thread ${resumeId}, starting fresh:`, error);
					thread = codex.startThread(threadOptions);
				}
			} else {
				thread = codex.startThread(threadOptions);
			}

			run.thread = thread;

			// Prompt-scoped engine: advertise the profile-scoped Skills/Commands/
			// Subagents PER-SESSION via the prompt (not the shared global AGENTS.md /
			// persistent client) so the active Profile scopes them correctly.
			// Codex reads AGENTS.md and `.agents/skills` itself; anything else the
			// repo carries (e.g. `.claude/skills`, the Clopen-only project block)
			// rides the same per-turn prompt context.
			const projectBridge = await resolveProjectBridge('codex', resolvedProjectPath, options.mcpContext?.projectId);
			const artifactsContext = buildArtifactsPromptContext('codex', profileId, projectBridge);
			// One `codex exec` per run. A message sent mid-turn stops the run's model
			// request at a step boundary and runs from the same thread — whose
			// rollout already holds every finished item — with the message (see
			// restartingRuns). The artifacts preamble rides the first message only:
			// the thread keeps it.
			const firstContext = artifactsContext || undefined;
			const runTurn = async function* (turnPrompt: UserMessage, signal: AbortSignal, context: string | undefined): AsyncGenerator<EngineOutput, void, unknown> {
				// A stopped run can leave a reasoning stream or a command open.
				state.reasoningStreamActive = false;
				yield* closeOpenCommands(state);
				const input = await buildCodexInput(turnPrompt, context);
				const { events } = await thread.runStreamed(input, { signal });

				for await (const event of events) {
					if (signal.aborted) break;

					switch (event.type) {
						case 'thread.started':
							yield* convertThreadStarted(event, state);
							break;

						case 'turn.started':
							yield* convertTurnStarted(state);
							break;

						case 'item.started':
							yield* convertItemStarted(event, state);
							break;

						case 'item.updated':
							yield* convertItemUpdated(event, state);
							break;

						case 'item.completed':
							yield* convertItemCompleted(event, state);
							break;

						case 'turn.completed':
							yield* convertTurnCompleted(event, state);
							break;

						case 'turn.failed':
							throw buildTurnError(event.error);

						case 'error': {
							const retry = convertReconnectNotice(event.message || '', state);
							if (retry) {
								yield retry;
								break;
							}
							throw new Error(event.message || 'Unknown Codex error');
						}
					}
				}

				yield buildResultEvent(state, signal.aborted);
			};
			yield* restartingRuns({
				inbox: run.inbox,
				prompt,
				signal: controller.signal,
				run: (turnPrompt, signal) => runTurn(turnPrompt, signal, turnPrompt === prompt ? firstContext : undefined),
			});
		} catch (error) {
			handleStreamError(error);
		} finally {
			// Snapshot the (possibly token-refreshed) auth.json back to DB so
			// refreshes survive across account switches (README §10.13 step 4).
			try {
				snapshotAuthJsonToActiveAccount();
			} catch (snapshotErr) {
				debug.warn('engine', 'Codex: post-stream auth.json snapshot failed (non-fatal):', snapshotErr);
			}
			// Retire THIS run only — another chat session of the same project may
			// still be streaming on this instance.
			this.runs.remove(run);
		}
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
	private async stopRuns(targets: CodexRun[]): Promise<void> {
		// Abort the local controller so the for-await loop exits even if the
		// SDK's signal propagation hangs.
		for (const run of targets) {
			if (!run.controller.signal.aborted) run.controller.abort();
			this.runs.remove(run);
		}
	}

	async interrupt(owner: AbortController): Promise<void> {
		await this.stopRuns(this.runs.select(owner));
	}

	/** Hand a message sent mid-turn to the run (see restartingRuns). */
	async steer(owner: AbortController, delivery: SteerDelivery): Promise<boolean> {
		const [run] = this.runs.select(owner);
		return !!run && run.inbox.offer([delivery]);
	}

	/**
	 * One-shot structured JSON generation via the SDK's native `outputSchema`.
	 * The CLI returns the JSON-serialised object as `Turn.finalResponse` (and
	 * as the text of the trailing `agent_message` item) — see codex-sdk
	 * `TurnOptions.outputSchema` in `dist/index.d.ts`.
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

		if (!this._isInitialized || !this.codex || (accountId != null && accountId !== this.currentAccountId)) {
			if (this._isInitialized) {
				await this.dispose();
			}
			await this.initialize(accountId);
		}
		if (!this.codex) {
			throw new Error('Codex client unavailable.');
		}

		// Refresh auth.json for the active account before the turn (cheap
		// idempotent op — keeps a freshly-refreshed on-disk token, see
		// credential.ts). Without this the structured turn could run on a stale
		// blob; without the finally-snapshot below, a refresh it performs would
		// be lost and the next stream would replay a revoked token.
		const structuredAccount = accountId != null
			? engineQueries.getAccount(accountId)
			: engineQueries.getActiveAccountForEngine('codex');
		if (structuredAccount) {
			applyAccountAuth(structuredAccount);
		}

		const controller = abortController || new AbortController();
		const resolvedProjectPath = resolveOsPath(projectPath);

		const thread = this.codex.startThread({
			model: modelId,
			workingDirectory: resolvedProjectPath,
			skipGitRepoCheck: true,
			sandboxMode: 'read-only',
			approvalPolicy: 'never',
			modelReasoningEffort: 'low',
		});

		debug.log('engine', `[codex structured] running with model=${modelId}`);

		try {
			const turn = await thread.run(prompt, {
				outputSchema: schema,
				signal: controller.signal,
			});

			if (!turn.finalResponse) {
				throw emptyGenerationError('Codex');
			}

			return extractJson<T>(turn.finalResponse);
		} finally {
			// Persist any token refresh the CLI performed during this turn so the
			// next stream doesn't replay an already-rotated (revoked) token.
			try {
				snapshotAuthJsonToActiveAccount();
			} catch (snapshotErr) {
				debug.warn('engine', 'Codex: post-structured auth.json snapshot failed (non-fatal):', snapshotErr);
			}
		}
	}
}

// ============================================================================
// Helpers
// ============================================================================

async function buildCodexInput(prompt: EngineQueryOptions['prompt'], prefixText?: string): Promise<CodexInput> {
	const items: Array<{ type: 'text'; text: string } | { type: 'local_image'; path: string }> = [];

	// Optional per-session context (e.g. the profile-scoped skills preamble),
	// prepended so it leads the turn.
	if (prefixText) {
		items.push({ type: 'text', text: prefixText });
	}

	for (const block of prompt.content) {
		if (block.type === 'text') {
			items.push({ type: 'text', text: block.text });
		} else if (block.type === 'image') {
			// Codex's SDK accepts local_image paths only — write the image
			// bytes to a tmp file, then pass the path.
			const tmpPath = await writeImageToTemp(block.data, block.mediaType);
			if (tmpPath) {
				items.push({ type: 'local_image', path: tmpPath });
			}
		}
		// Document blocks (PDF) — Codex SDK has no document input. Skipped.
	}

	if (items.length === 0) {
		return '';
	}
	if (items.length === 1 && items[0].type === 'text') {
		return items[0].text;
	}
	return items;
}

async function writeImageToTemp(base64: string, mediaType: string): Promise<string | null> {
	try {
		const ext = mediaType.split('/')[1]?.split('+')[0] || 'png';
		const tmpDir = path.join(os.tmpdir(), 'clopen-codex');
		if (!fs.existsSync(tmpDir)) fs.mkdirSync(tmpDir, { recursive: true });
		const tmpPath = path.join(tmpDir, `${crypto.randomUUID()}.${ext}`);
		const buffer = Buffer.from(base64, 'base64');
		fs.writeFileSync(tmpPath, buffer);
		return tmpPath;
	} catch (err) {
		debug.warn('engine', 'Codex: failed to write image attachment:', err);
		return null;
	}
}
