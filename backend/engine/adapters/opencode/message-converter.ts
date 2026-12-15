/**
 * Open Code → EngineOutput builders.
 *
 * Pure constructors for the unified messages the turn assembler (./turn.ts)
 * emits, plus Open Code 2's tool vocabulary: tool names mapped to the canonical
 * names the chat renders, and tool inputs normalized to the unified input types.
 *
 * Content blocks are split into separate messages:
 * - Consecutive text → one assistant message
 * - Each tool_use → its own assistant message (+ its tool_result user message)
 */

import { resolveOpenCodeToolName } from '../../../mcp';
import { toCanonicalToolName } from '$shared/types/unified';
import { TurnTally, callUsage } from '../usage-billing';
import type {
	EngineOutput,
	UserMessage,
	AssistantMessage,
	ReasoningMessage,
	TextDeltaEvent,
	StreamLifecycleEvent,
	SuccessResultEvent,
	SystemInitEvent,
	TurnBilling,
	ToolUseBlock,
	TokenUsage,
	StopReason,
	BashInput,
	ReadInput,
	EditInput,
	WriteInput,
	GlobInput,
	GrepInput,
	WebFetchInput,
	WebSearchInput,
	AskUserQuestionInput,
	ListMcpResourcesInput,
	ReadMcpResourceInput,
	TodoWriteInput,
	PatchInput,
	AgentInput,
	SkillInput,
	MessageEngine,
} from '$shared/types/unified';

// ============================================================
// Types
// ============================================================

/** Raw tool input as Open Code reports it. */
export type OCToolInput = Record<string, unknown>;

/** The provider/model a turn runs on — stamped on every message it emits. */
export interface TurnModel {
	providerId: string;
	modelId: string;
}

/** Token counts as Open Code 2 reports them per step. */
export interface OCTokens {
	input: number;
	output: number;
	reasoning: number;
	cache: { read: number; write: number };
}

/** One finished model call: what it used and what Open Code priced it at. */
export interface OCStepUsage {
	messageId: string;
	modelId: string;
	tokens: OCTokens;
	cost: number;
}

type NormalizedToolInput =
	| BashInput | ReadInput | EditInput | WriteInput
	| GlobInput | GrepInput | WebFetchInput | WebSearchInput
	| AskUserQuestionInput | TodoWriteInput
	| ListMcpResourcesInput | ReadMcpResourceInput
	| PatchInput | AgentInput | SkillInput
	| Record<string, unknown>;

// ============================================================
// Tool Name Mapping
// ============================================================

/**
 * Open Code tool ids → canonical tool names (for UI rendering).
 *
 * Open Code 2's built-ins are shell, read, edit, write, glob, grep, webfetch,
 * websearch, question, skill, subagent and todowrite, plus the MCP resource
 * tools it exposes once Code Mode is off. The Open Code 1 names stay mapped:
 * sessions carried over from it still hold them, and so do permission rules
 * users wrote against them (see ./stream.ts).
 */
export const TOOL_NAME_MAP: Record<string, string> = {
	// File operations
	'shell': 'Bash',
	'bash': 'Bash',
	'view': 'Read',
	'read': 'Read',
	'write': 'Write',
	'edit': 'Edit',
	'patch': 'Patch',
	// OpenAI GPT-5 family emits `apply_patch` with a V4A-format `patch_text`
	// payload. Normalize to canonical `Patch` so PatchTool.svelte renders it.
	'apply_patch': 'Patch',
	// Search & discovery
	'glob': 'Glob',
	'grep': 'Grep',
	'list': 'List',
	// Web
	'fetch': 'WebFetch',
	'web_fetch': 'WebFetch',
	'webfetch': 'WebFetch',
	'web_search': 'WebSearch',
	'websearch': 'WebSearch',
	// Task management
	'todo_write': 'TodoWrite',
	'todowrite': 'TodoWrite',
	'todoread': 'TodoWrite',
	// Agent / sub-agent
	'subagent': 'Agent',
	'task': 'Agent',
	// User interaction
	'question': 'AskUserQuestion',
	// Code intelligence & utilities
	'skill': 'Skill',
	'lsp': 'Lsp',
	// MCP resources
	'list_mcp_resources': 'ListMcpResources',
	'read_mcp_resource': 'ReadMcpResource',
	'opencode_list_mcp_resources': 'ListMcpResources',
	'opencode_read_mcp_resource': 'ReadMcpResource',
};

/** Map an Open Code tool name to the canonical UI tool name. */
export function mapToolName(openCodeToolName: string): string {
	// A Clopen MCP tool (resolves via the single source in backend/mcp)
	const mcpName = resolveOpenCodeToolName(openCodeToolName);
	if (mcpName) return mcpName;

	const lower = openCodeToolName.toLowerCase();
	const mapped = TOOL_NAME_MAP[lower] || TOOL_NAME_MAP[openCodeToolName] || openCodeToolName;
	return toCanonicalToolName(mapped);
}

// ============================================================
// Tool Input Normalizer Helpers
// ============================================================

/** First present value among `keys`. */
function pick(raw: OCToolInput, ...keys: string[]): unknown {
	for (const key of keys) {
		if (raw[key] != null) return raw[key];
	}
	return undefined;
}

function str(raw: OCToolInput, ...keys: string[]): string {
	const val = pick(raw, ...keys);
	return val != null ? String(val) : '';
}

function optStr(raw: OCToolInput, ...keys: string[]): string | undefined {
	const val = pick(raw, ...keys);
	return val != null ? String(val) : undefined;
}

function optNum(raw: OCToolInput, ...keys: string[]): number | undefined {
	const val = pick(raw, ...keys);
	return val != null ? Number(val) : undefined;
}

function optBool(raw: OCToolInput, ...keys: string[]): boolean | undefined {
	const val = pick(raw, ...keys);
	return val != null ? Boolean(val) : undefined;
}

function camelToSnake(s: string): string {
	return s.replace(/[A-Z]/g, letter => `_${letter.toLowerCase()}`);
}

// ============================================================
// Per-Tool Input Normalizers
// ============================================================

function normalizeReadInput(raw: OCToolInput): ReadInput {
	const result: ReadInput = { filePath: str(raw, 'path', 'filePath', 'file_path') };
	const offset = optNum(raw, 'offset');
	if (offset != null) result.offset = offset;
	const limit = optNum(raw, 'limit');
	if (limit != null) result.limit = limit;
	return result;
}

function normalizeEditInput(raw: OCToolInput): EditInput {
	const result: EditInput = {
		filePath: str(raw, 'path', 'filePath', 'file_path'),
		oldString: str(raw, 'oldString', 'old_string'),
		newString: str(raw, 'newString', 'new_string'),
	};
	const replaceAll = optBool(raw, 'replaceAll', 'replace_all');
	if (replaceAll != null) result.replaceAll = replaceAll;
	return result;
}

function normalizeWriteInput(raw: OCToolInput): WriteInput {
	return {
		filePath: str(raw, 'path', 'filePath', 'file_path'),
		content: str(raw, 'content'),
	};
}

function normalizeBashInput(raw: OCToolInput): BashInput {
	const result: BashInput = { command: str(raw, 'command') };
	const timeout = optNum(raw, 'timeout');
	if (timeout != null) result.timeout = timeout;
	const description = optStr(raw, 'description');
	if (description != null) result.description = description;
	const runInBackground = optBool(raw, 'background', 'runInBackground', 'run_in_background');
	if (runInBackground != null) result.runInBackground = runInBackground;
	return result;
}

function normalizeGlobInput(raw: OCToolInput): GlobInput {
	const result: GlobInput = { pattern: str(raw, 'pattern') };
	const path = optStr(raw, 'path');
	if (path != null) result.path = path;
	return result;
}

function normalizeGrepInput(raw: OCToolInput): GrepInput {
	const result: GrepInput = { pattern: str(raw, 'pattern') };
	const path = optStr(raw, 'path');
	if (path != null) result.path = path;
	// Open Code filters files with `include`
	const glob = optStr(raw, 'glob', 'include');
	if (glob != null) result.glob = glob;
	const outputMode = optStr(raw, 'outputMode', 'output_mode') as GrepInput['outputMode'];
	if (outputMode != null) result.outputMode = outputMode;
	const type = optStr(raw, 'type');
	if (type != null) result.type = type;
	const headLimit = optNum(raw, 'headLimit', 'head_limit', 'limit');
	if (headLimit != null) result.headLimit = headLimit;
	const offset = optNum(raw, 'offset');
	if (offset != null) result.offset = offset;
	const multiline = optBool(raw, 'multiline');
	if (multiline != null) result.multiline = multiline;
	const caseSensitive = optBool(raw, 'caseSensitive');
	const caseInsensitive = optBool(raw, 'caseInsensitive', '-i') ?? (caseSensitive != null ? !caseSensitive : undefined);
	if (caseInsensitive != null) result.caseInsensitive = caseInsensitive;
	const beforeContext = optNum(raw, 'beforeContext', '-B');
	if (beforeContext != null) result.beforeContext = beforeContext;
	const afterContext = optNum(raw, 'afterContext', '-A');
	if (afterContext != null) result.afterContext = afterContext;
	const context = optNum(raw, 'context', '-C');
	if (context != null) result.context = context;
	const lineNumbers = optBool(raw, 'lineNumbers', '-n');
	if (lineNumbers != null) result.lineNumbers = lineNumbers;
	return result;
}

function normalizeWebFetchInput(raw: OCToolInput): WebFetchInput {
	return {
		url: str(raw, 'url'),
		// Open Code asks for a `format`; the unified input carries a `prompt`
		prompt: str(raw, 'prompt') || str(raw, 'format'),
	};
}

function normalizeWebSearchInput(raw: OCToolInput): WebSearchInput {
	const result: WebSearchInput = { query: str(raw, 'query') };
	const allowedDomains = pick(raw, 'allowedDomains', 'allowed_domains');
	if (Array.isArray(allowedDomains) && allowedDomains.length) result.allowedDomains = allowedDomains as string[];
	const blockedDomains = pick(raw, 'blockedDomains', 'blocked_domains');
	if (Array.isArray(blockedDomains) && blockedDomains.length) result.blockedDomains = blockedDomains as string[];
	return result;
}

function normalizeAskUserQuestionInput(raw: OCToolInput): AskUserQuestionInput {
	return { questions: (raw.questions ?? []) as AskUserQuestionInput['questions'] };
}

function normalizeListMcpResourcesInput(raw: OCToolInput): ListMcpResourcesInput {
	const result: ListMcpResourcesInput = {};
	const server = optStr(raw, 'server');
	if (server != null) result.server = server;
	return result;
}

function normalizeReadMcpResourceInput(raw: OCToolInput): ReadMcpResourceInput {
	return { server: str(raw, 'server'), uri: str(raw, 'uri') };
}

function normalizeTodoWriteInput(raw: OCToolInput): TodoWriteInput {
	const todos = Array.isArray(raw.todos) ? raw.todos as Array<Record<string, unknown>> : [];
	return {
		todos: todos.map(todo => ({
			content: String(todo.content ?? ''),
			// Open Code also has `cancelled`; the list shows it as done.
			status: todo.status === 'cancelled' ? 'completed' : (todo.status as TodoWriteInput['todos'][number]['status']) ?? 'pending',
			activeForm: String(todo.activeForm ?? todo.content ?? ''),
		})),
	};
}

/**
 * Handle both Open Code's `patch` tool (`{ file_path, patch }`) and OpenAI
 * GPT-5's `apply_patch` (`{ patch_text }`). For apply_patch the first file path
 * comes from the V4A header so the Patch tool header has something meaningful;
 * the full patch body still shows every file.
 */
function normalizePatchInput(raw: OCToolInput): PatchInput {
	const patchBody = str(raw, 'patchText', 'patch_text') || str(raw, 'patch');
	let filePath = str(raw, 'path', 'filePath', 'file_path');
	if (!filePath && patchBody) {
		const match = patchBody.match(/^\*\*\*\s+(?:Add|Update|Delete)\s+File:\s*(.+)$/m);
		if (match) filePath = match[1].trim();
	}
	return { filePath, patch: patchBody };
}

/**
 * Open Code's `subagent` tool (`task` in Open Code 1) dispatches a named agent.
 * Some providers emit snake_case args like `subagent_type`; all map to the
 * unified `AgentInput` so the Agent block renders like Claude's.
 */
function normalizeAgentInput(raw: OCToolInput): AgentInput {
	const input: AgentInput = {
		prompt: str(raw, 'prompt', 'task', 'instruction'),
		description: str(raw, 'description'),
		subagentType: optStr(raw, 'agent', 'subagentType', 'subagent_type', 'agentType', 'agent_type', 'name') ?? 'general',
	};
	const model = optStr(raw, 'model');
	if (model) input.model = model;
	const resume = optStr(raw, 'sessionID');
	if (resume) input.resume = resume;
	return input;
}

function normalizeSkillInput(raw: OCToolInput): SkillInput {
	return { skill: str(raw, 'id', 'skill', 'name') };
}

/** Normalize Open Code tool input → the unified input of its canonical tool. */
export function normalizeToolInput(canonicalName: string, raw: OCToolInput): NormalizedToolInput {
	// MCP tools — input passes through as-is
	if (canonicalName.startsWith('mcp__')) return raw;

	switch (canonicalName) {
		case 'Read': return normalizeReadInput(raw);
		case 'Edit': return normalizeEditInput(raw);
		case 'Write': return normalizeWriteInput(raw);
		case 'Bash': return normalizeBashInput(raw);
		case 'Glob': return normalizeGlobInput(raw);
		case 'Grep': return normalizeGrepInput(raw);
		case 'WebFetch': return normalizeWebFetchInput(raw);
		case 'WebSearch': return normalizeWebSearchInput(raw);
		case 'AskUserQuestion': return normalizeAskUserQuestionInput(raw);
		case 'ListMcpResources': return normalizeListMcpResourcesInput(raw);
		case 'ReadMcpResource': return normalizeReadMcpResourceInput(raw);
		case 'TodoWrite': return normalizeTodoWriteInput(raw);
		case 'Patch': return normalizePatchInput(raw);
		case 'Agent': return normalizeAgentInput(raw);
		case 'Skill': return normalizeSkillInput(raw);
		default: {
			// Unknown tool: generic camelCase → snake_case key normalization
			const normalized: Record<string, unknown> = {};
			for (const [key, value] of Object.entries(raw)) normalized[camelToSnake(key)] = value;
			return normalized;
		}
	}
}

/** Parse a streamed tool-input JSON string; `{}` while it is still incomplete. */
export function parseToolInput(text: string | undefined): OCToolInput {
	if (!text) return {};
	try {
		const parsed = JSON.parse(text);
		return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as OCToolInput : {};
	} catch {
		return {};
	}
}

// ============================================================
// Tool Output
// ============================================================

/** Open Code 2 tool output content: text, or a file it produced. */
export type OCToolContent =
	| { type: 'text'; text: string }
	| { type: 'file'; uri: string; mime: string; name?: string };

/** A tool's output as the text the chat shows. */
export function toolContentText(content: readonly OCToolContent[] | undefined): string {
	return (content ?? [])
		.map(item => item.type === 'text' ? item.text : `[file: ${item.name ?? item.uri}]`)
		.join('\n');
}

/**
 * Output patterns that mean a tool failed even though it reported success
 * (e.g. "Error: File not found" as plain output).
 */
const ERROR_CONTENT_PATTERNS = [
	/^Error:\s/i,
	/^ENOENT:\s/i,
	/^EPERM:\s/i,
	/^EACCES:\s/i,
	/^Command failed/i,
	/^Permission denied/i,
];

export function looksLikeToolError(content: string): boolean {
	return ERROR_CONTENT_PATTERNS.some(pattern => pattern.test(content));
}

// ============================================================
// Usage
// ============================================================

/** Map Open Code's finish reason → unified StopReason */
export function mapStopReason(finish: string | undefined): StopReason | null {
	switch (finish) {
		case 'tool-calls': return 'tool_use';
		case 'stop': return 'end_turn';
		case 'length': return 'max_tokens';
		default: return finish ? 'end_turn' : null;
	}
}

export function mapUsage(tokens: OCTokens | undefined): TokenUsage | null {
	if (!tokens) return null;
	return {
		inputTokens: tokens.input || 0,
		outputTokens: tokens.output || 0,
		cacheCreationInputTokens: tokens.cache?.write || 0,
		cacheReadInputTokens: tokens.cache?.read || 0,
	};
}

/**
 * What the turn spent. Open Code reports each step (each model call) with its
 * own tokens and the USD it priced it at, so the turn is the sum of all of
 * them — a subagent's included, since it ran on the user's account too. Open
 * Code counts reasoning apart from output; it is billed as output, so it is
 * added in.
 */
export function buildOpenCodeBilling(steps: readonly OCStepUsage[]): TurnBilling | undefined {
	const tally = new TurnTally();
	for (const step of steps) {
		const reasoning = step.tokens.reasoning || 0;
		tally.add(callUsage(step.modelId || 'unknown', {
			input: step.tokens.input,
			output: (step.tokens.output || 0) + reasoning,
			cacheRead: step.tokens.cache?.read,
			cacheWrite: step.tokens.cache?.write,
			reasoning,
			costUsd: Number.isFinite(step.cost) ? step.cost : null,
		}), step.messageId);
	}
	return tally.isEmpty ? undefined : { scope: 'turn', entries: tally.entries() };
}

// ============================================================
// Builders
// ============================================================

function engineOf(model: TurnModel): MessageEngine {
	return { type: 'opencode', provider: model.providerId, model: { id: model.modelId, name: '' }, account: { id: 0, name: '' } };
}

const ROOT_PARENT = { messageId: null, sessionId: null, toolUseId: null };

export function convertSystemInitMessage(sessionId: string, model: string): SystemInitEvent {
	return {
		type: 'system_init',
		sessionId,
		model,
		engine: 'opencode',
		tools: [],
		mcpServers: [],
	};
}

export function convertStreamStart(sessionId: string, reasoning = false): StreamLifecycleEvent {
	return { type: 'stream_event', event: 'start', sessionId, reasoning };
}

export function convertStreamStop(sessionId: string, reasoning = false): StreamLifecycleEvent {
	return { type: 'stream_event', event: 'stop', sessionId, reasoning };
}

export function convertPartialTextDelta(text: string, sessionId: string, reasoning = false): TextDeltaEvent {
	return { type: 'stream_event', event: 'delta', sessionId, text, reasoning };
}

/** Finished text of one model call as an assistant message. */
export function convertTextMessage(
	text: string,
	model: TurnModel,
	sessionId: string,
	stopReason: StopReason | null = null,
	usage: TokenUsage | null = null,
): AssistantMessage {
	return {
		type: 'assistant',
		createdAt: new Date().toISOString(),
		messageId: crypto.randomUUID(),
		sessionId,
		parent: ROOT_PARENT,
		engine: engineOf(model),
		content: [{ type: 'text', text }],
		stopReason,
		usage,
	};
}

/** A tool call as an assistant message holding only the tool_use (result follows separately). */
export function convertToolUse(
	callId: string,
	toolName: string,
	input: OCToolInput,
	model: TurnModel,
	sessionId: string,
	parentToolUseId?: string,
): AssistantMessage {
	const name = mapToolName(toolName || 'unknown');
	return {
		type: 'assistant',
		createdAt: new Date().toISOString(),
		messageId: crypto.randomUUID(),
		sessionId,
		parent: { ...ROOT_PARENT, toolUseId: parentToolUseId || null },
		engine: engineOf(model),
		content: [{
			type: 'tool_use',
			id: callId,
			name,
			input: normalizeToolInput(name, input),
			result: null,
			subActivities: [],
			skillPrompt: null,
			interrupted: false,
		} as ToolUseBlock],
		stopReason: 'tool_use',
		usage: null,
	};
}

/** A tool's outcome as a user message carrying the tool_result. */
export function convertToolResult(
	callId: string,
	content: string,
	isError: boolean,
	model: TurnModel,
	sessionId: string,
	parentToolUseId?: string,
): UserMessage {
	return {
		type: 'user',
		createdAt: new Date().toISOString(),
		messageId: crypto.randomUUID(),
		sessionId,
		parent: { ...ROOT_PARENT, toolUseId: parentToolUseId || null },
		engine: engineOf(model),
		content: [{ type: 'tool_result', toolUseId: callId, content, isError }],
		synthetic: true,
	};
}

export function convertReasoningMessage(
	text: string,
	model: TurnModel,
	sessionId: string,
	parentToolUseId?: string,
): ReasoningMessage {
	return {
		type: 'reasoning',
		createdAt: new Date().toISOString(),
		messageId: crypto.randomUUID(),
		sessionId,
		parent: { ...ROOT_PARENT, toolUseId: parentToolUseId || null },
		engine: engineOf(model),
		text,
	};
}

/** The turn's result: what the last step stopped on, and what every step spent. */
export function convertResultMessage(
	sessionId: string,
	lastStep: { finish?: string; tokens?: OCTokens } | null,
	steps: readonly OCStepUsage[],
): EngineOutput {
	const billing = buildOpenCodeBilling(steps);
	return {
		type: 'result',
		subtype: 'success',
		sessionId,
		numTurns: 1,
		usage: mapUsage(lastStep?.tokens) || {
			inputTokens: 0, outputTokens: 0,
			cacheCreationInputTokens: 0, cacheReadInputTokens: 0,
		},
		stopReason: lastStep?.finish || null,
		...(billing ? { billing } : {}),
	} as SuccessResultEvent;
}
