/**
 * One Open Code turn, assembled from the host's event stream.
 *
 * Open Code 2 reports a turn as fine-grained events — `session.step.*` per model
 * call, `session.text.*` / `session.reasoning.*` per content block (addressed by
 * message id and ordinal), `session.tool.*` per call — for every session the
 * host runs. This class takes the whole stream, keeps what belongs to its
 * session and the subagents it spawned, and turns it into EngineOutput in the
 * order the chat renders it. It does no I/O: ./stream.ts owns the host calls,
 * this owns the shape — which is what lets it be tested against recorded events.
 *
 * Three things about the stream decide the shape here:
 *
 * - `ended` events arrive late. A text or reasoning block's `ended` can come
 *   after the tool call that followed it, so blocks are flushed at the boundary
 *   from the deltas seen so far, and a late `ended` only fills in a block that
 *   has not been flushed yet.
 * - Subagents run in the background. The `subagent` tool returns at once ("the
 *   subagent is working in the background"); the child's own session runs, and
 *   when it goes idle Open Code wakes the parent again with its result. The tool
 *   result is held until the child finishes, so the Agent block ends with what
 *   the child produced, and the turn does not end while a child still runs.
 * - A turn can span several executions: a message sent mid-turn (steering) or a
 *   subagent's result can start the session again after it went idle.
 */

import type { EngineOutput, StopReason, TokenUsage } from '$shared/types/unified';
import type { HostEvent } from './host';
import {
	convertPartialTextDelta,
	convertReasoningMessage,
	convertResultMessage,
	convertStreamStart,
	convertStreamStop,
	convertTextMessage,
	convertToolResult,
	convertToolUse,
	looksLikeToolError,
	mapStopReason,
	mapUsage,
	parseToolInput,
	toolContentText,
	type OCStepUsage,
	type OCTokens,
	type OCToolContent,
	type OCToolInput,
	type TurnModel,
} from './message-converter';
import { formatSessionError } from './error-handler';
import { engineRetryStatus, retryGiveUpMessage } from '$shared/utils/engine-status';

/** How a turn ended, once it has. */
export type TurnOutcome =
	| { kind: 'succeeded' }
	| { kind: 'interrupted' }
	| { kind: 'failed'; message: string; giveUp?: boolean };

interface TextBlock {
	text: string;
	flushed: boolean;
}

interface ToolCall {
	name: string;
	/** Session the call ran in — the root, or a subagent's. */
	sessionId: string;
	emitted: boolean;
	finished: boolean;
}

interface Subagent {
	/** The `subagent` call that started it, which its activity nests under. */
	callId: string;
	/** Its last finished text — the Agent block's result. */
	lastText: string;
}

/**
 * Tool calls are keyed by session and message: call ids are the provider's,
 * and many OpenAI-compatible providers number them per response (`call_1`), so
 * a subagent's first call and its parent's share one.
 */
function callKey(sessionId: string, messageId: string, callId: string): string {
	return `${sessionId}:${messageId}:${callId}`;
}

/** A subagent's tool call id, unique in the chat its activity is shown in. */
function childToolUseId(sessionId: string, callId: string): string {
	return `${sessionId}:${callId}`;
}

/** Tools whose result Open Code hands back before the work is done. */
const BACKGROUND_TOOLS = new Set(['subagent', 'task']);

export class OpenCodeTurn {
	readonly sessionId: string;
	private model: TurnModel;
	private streaming = false;
	private reasoningStreaming = false;
	private reasoningText = '';
	/** Root text blocks, keyed `<message>:<ordinal>`, in arrival order. */
	private texts = new Map<string, TextBlock>();
	/** Reasoning blocks already flushed, so a late `ended` is not shown twice. */
	private flushedReasoning = new Set<string>();
	private calls = new Map<string, ToolCall>();
	/** Child session → the subagent it is (nested subagents map to their root call). */
	private children = new Map<string, Subagent>();
	/** `subagent` calls whose result waits for the child to finish. */
	private pendingSubagents = new Set<string>();
	private steps: OCStepUsage[] = [];
	private lastStep: { finish?: string; tokens?: OCTokens } | null = null;
	private rootBusy = false;
	private _outcome: TurnOutcome | null = null;

	constructor(sessionId: string, model: TurnModel) {
		this.sessionId = sessionId;
		this.model = model;
	}

	get outcome(): TurnOutcome | null {
		return this._outcome;
	}

	/** Tool name a call was opened with — what a permission request names. */
	toolName(sessionId: string, messageId: string, callId: string): string | undefined {
		return this.calls.get(callKey(sessionId, messageId, callId))?.name;
	}

	/** Whether `sessionId` is this turn's session or one of its subagents. */
	owns(sessionId: string): boolean {
		return sessionId === this.sessionId || this.children.has(sessionId);
	}

	/** Open the stream — right after the system init. */
	*begin(): Generator<EngineOutput> {
		yield* this.startStream();
	}

	/**
	 * Start the next turn on the same session: a message sent mid-turn arrived
	 * after this one ended. Its result sums its own steps only.
	 */
	*next(): Generator<EngineOutput> {
		this._outcome = null;
		this.steps = [];
		this.lastStep = null;
		this.texts.clear();
		yield* this.startStream();
	}

	/** Close the stream and report the turn — once it succeeded. */
	*finish(): Generator<EngineOutput> {
		yield* this.flushReasoning();
		yield* this.stopStream();
		yield convertResultMessage(this.sessionId, this.lastStep, this.steps);
	}

	/** Close the stream without a result — a turn that was stopped or failed. */
	*close(): Generator<EngineOutput> {
		yield* this.flushReasoning();
		yield* this.stopStream();
	}

	*handle(event: HostEvent): Generator<EngineOutput> {
		switch (event.type) {
			case 'session.created': {
				const { sessionID, parentID } = event.data;
				// A grandchild's activity nests under the same root Agent block.
				const parent = parentID ? this.children.get(parentID) : undefined;
				if (parent && !this.children.has(sessionID)) this.children.set(sessionID, { callId: parent.callId, lastText: '' });
				break;
			}

			case 'session.tool.progress': {
				// A `subagent` call names its child session here.
				const { sessionID, id, metadata } = event.data;
				const child = typeof metadata.sessionID === 'string' ? metadata.sessionID : null;
				if (!child || !this.owns(sessionID) || !this.pendingSubagents.has(id)) break;
				if (!this.children.has(child)) this.children.set(child, { callId: id, lastText: '' });
				break;
			}

			case 'session.execution.started':
				if (event.data.sessionID === this.sessionId) this.rootBusy = true;
				break;

			case 'session.step.started':
				if (event.data.sessionID === this.sessionId) {
					this.model = { providerId: event.data.model.providerID, modelId: event.data.model.id };
				}
				break;

			case 'session.reasoning.started':
				if (event.data.sessionID !== this.sessionId) break;
				if (!this.reasoningStreaming) {
					this.reasoningStreaming = true;
					this.reasoningText = '';
					yield convertStreamStart(this.sessionId, true);
				}
				break;

			case 'session.reasoning.delta':
				if (event.data.sessionID !== this.sessionId || !this.reasoningStreaming) break;
				this.reasoningText += event.data.delta;
				yield convertPartialTextDelta(event.data.delta, this.sessionId, true);
				break;

			case 'session.reasoning.ended': {
				const { sessionID, assistantMessageID, ordinal, text } = event.data;
				const child = this.children.get(sessionID);
				if (child) {
					// A subagent's thinking belongs to its Agent block; only the finished block is shown.
					if (text.trim()) yield convertReasoningMessage(text, this.model, this.sessionId, child.callId);
					break;
				}
				if (sessionID !== this.sessionId) break;
				const key = `${assistantMessageID}:${ordinal}`;
				if (this.flushedReasoning.has(key)) break;
				if (text.length > this.reasoningText.length) this.reasoningText = text;
				yield* this.flushReasoning(key);
				break;
			}

			case 'session.text.started':
				if (event.data.sessionID !== this.sessionId) break;
				yield* this.flushReasoning();
				this.textBlock(event.data.assistantMessageID, event.data.ordinal);
				yield* this.startStream();
				break;

			case 'session.text.delta': {
				if (event.data.sessionID !== this.sessionId) break;
				yield* this.flushReasoning();
				const block = this.textBlock(event.data.assistantMessageID, event.data.ordinal);
				if (block.flushed) break;
				block.text += event.data.delta;
				yield* this.startStream();
				yield convertPartialTextDelta(event.data.delta, this.sessionId);
				break;
			}

			case 'session.text.ended': {
				const { sessionID, assistantMessageID, ordinal, text } = event.data;
				const child = this.children.get(sessionID);
				if (child) {
					if (text.trim()) child.lastText = text;
					break;
				}
				if (sessionID !== this.sessionId) break;
				const block = this.textBlock(assistantMessageID, ordinal);
				if (!block.flushed) block.text = text;
				break;
			}

			case 'session.tool.input.started': {
				const { sessionID, assistantMessageID, id, name } = event.data;
				if (!this.owns(sessionID)) break;
				const key = callKey(sessionID, assistantMessageID, id);
				if (!this.calls.has(key)) this.calls.set(key, { name, sessionId: sessionID, emitted: false, finished: false });
				if (sessionID === this.sessionId) yield* this.flushReasoning();
				break;
			}

			case 'session.tool.called': {
				const { sessionID, assistantMessageID, id, input } = event.data;
				if (!this.owns(sessionID)) break;
				const key = callKey(sessionID, assistantMessageID, id);
				const call = this.calls.get(key) ?? { name: 'unknown', sessionId: sessionID, emitted: false, finished: false };
				this.calls.set(key, call);
				if (call.emitted) break;
				call.emitted = true;
				const child = this.children.get(sessionID);
				if (child) {
					yield convertToolUse(childToolUseId(sessionID, id), call.name, input as OCToolInput, this.model, this.sessionId, child.callId);
					break;
				}
				// Open Code keeps text and tool calls in one message: show the text
				// so far before the tool can replace its placeholder.
				yield* this.flushReasoning();
				yield* this.stopStream();
				yield* this.flushTexts();
				yield convertToolUse(id, call.name, input as OCToolInput, this.model, this.sessionId);
				if (BACKGROUND_TOOLS.has(call.name)) this.pendingSubagents.add(id);
				yield* this.startStream();
				break;
			}

			case 'session.tool.success':
			case 'session.tool.failed': {
				const { sessionID, assistantMessageID, id } = event.data;
				if (!this.owns(sessionID)) break;
				const call = this.calls.get(callKey(sessionID, assistantMessageID, id));
				const child = this.children.get(sessionID);
				if (!call || call.finished || (!child && this.pendingSubagents.has(id))) break;
				call.finished = true;
				const failed = event.type === 'session.tool.failed';
				const content = toolContentText(event.data.content as OCToolContent[] | undefined)
					|| (failed ? formatSessionError(event.data.error) : '');
				const isError = failed || looksLikeToolError(content);
				if (child) {
					yield convertToolResult(childToolUseId(sessionID, id), content, isError, this.model, this.sessionId, child.callId);
					break;
				}
				yield* this.stopStream();
				yield convertToolResult(id, content, isError, this.model, this.sessionId);
				yield* this.startStream();
				break;
			}

			case 'experimental.job.updated': {
				const info = event.data.info;
				if (info.kind !== 'subagent' || info.status === 'running') break;
				yield* this.finishSubagent(info.childSessionID, info.status !== 'completed');
				break;
			}

			case 'session.step.ended': {
				const { sessionID, assistantMessageID, finish, tokens, cost } = event.data;
				if (!this.owns(sessionID)) break;
				this.steps.push({ messageId: assistantMessageID, modelId: this.model.modelId, tokens, cost });
				if (sessionID !== this.sessionId) break;
				this.lastStep = { finish, tokens };
				yield* this.flushReasoning();
				yield* this.stopStream();
				yield* this.flushTexts(mapStopReason(finish), mapUsage(tokens));
				yield* this.startStream();
				break;
			}

			case 'session.step.failed': {
				const { sessionID, assistantMessageID, tokens, cost } = event.data;
				if (!this.owns(sessionID) || !tokens) break;
				this.steps.push({ messageId: assistantMessageID, modelId: this.model.modelId, tokens, cost: cost ?? 0 });
				break;
			}

			case 'session.retry.scheduled': {
				const { sessionID, attempt, at, error } = event.data;
				if (sessionID !== this.sessionId) break;
				const message = formatSessionError(error);
				// A retry not worth waiting for (an hour-long `retry-after` from an
				// exhausted free tier) ends the turn now; any other shows its countdown.
				const giveUp = retryGiveUpMessage({ delayMs: at - Date.now(), error: message, httpStatus: error.status ?? null });
				if (giveUp) {
					this._outcome = { kind: 'failed', message: giveUp, giveUp: true };
					break;
				}
				yield engineRetryStatus(this.sessionId, { attempt, retryAt: at, error: message, httpStatus: error.status ?? null });
				break;
			}

			case 'session.execution.succeeded': {
				const { sessionID } = event.data;
				if (this.children.has(sessionID)) {
					// The job event normally reports this; a child run without one still ends.
					yield* this.finishSubagent(sessionID, false);
					break;
				}
				if (sessionID !== this.sessionId) break;
				this.rootBusy = false;
				if (this.pendingSubagents.size === 0) this._outcome = { kind: 'succeeded' };
				break;
			}

			case 'session.execution.failed': {
				const { sessionID, error } = event.data;
				if (this.children.has(sessionID)) {
					yield* this.finishSubagent(sessionID, true, formatSessionError(error));
					break;
				}
				if (sessionID !== this.sessionId) break;
				this.rootBusy = false;
				this._outcome = { kind: 'failed', message: formatSessionError(error, this.model.providerId) };
				break;
			}

			case 'session.execution.interrupted': {
				const { sessionID, reason } = event.data;
				if (this.children.has(sessionID)) {
					yield* this.finishSubagent(sessionID, true, 'The subagent was stopped.');
					break;
				}
				if (sessionID !== this.sessionId) break;
				this.rootBusy = false;
				this._outcome = reason === 'user'
					? { kind: 'interrupted' }
					: { kind: 'failed', message: `Open Code stopped the turn (${reason}). Send the message again.` };
				break;
			}
		}
	}

	/** Whether the root session is mid-execution. */
	get busy(): boolean {
		return this.rootBusy;
	}

	private textBlock(messageId: string, ordinal: number): TextBlock {
		const key = `${messageId}:${ordinal}`;
		let block = this.texts.get(key);
		if (!block) {
			block = { text: '', flushed: false };
			this.texts.set(key, block);
		}
		return block;
	}

	private *startStream(): Generator<EngineOutput> {
		if (this.streaming) return;
		this.streaming = true;
		yield convertStreamStart(this.sessionId);
	}

	private *stopStream(): Generator<EngineOutput> {
		if (!this.streaming) return;
		this.streaming = false;
		yield convertStreamStop(this.sessionId);
	}

	/** Emit the reasoning streamed so far as a finished block. */
	private *flushReasoning(key?: string): Generator<EngineOutput> {
		if (!this.reasoningStreaming) return;
		this.reasoningStreaming = false;
		if (key) this.flushedReasoning.add(key);
		yield convertStreamStop(this.sessionId, true);
		if (this.reasoningText.trim()) yield convertReasoningMessage(this.reasoningText, this.model, this.sessionId);
		this.reasoningText = '';
	}

	/**
	 * Emit every text block not shown yet as one assistant message. `stopReason`
	 * and `usage` mark the step's last message.
	 */
	private *flushTexts(stopReason: StopReason | null = null, usage: TokenUsage | null = null): Generator<EngineOutput> {
		const pending = [...this.texts.values()].filter(block => !block.flushed);
		for (const block of pending) block.flushed = true;
		const text = pending.map(block => block.text).filter(Boolean).join('\n\n');
		if (text) yield convertTextMessage(text, this.model, this.sessionId, stopReason, usage);
	}

	/** A subagent finished: its Agent block gets the child's last words. */
	private *finishSubagent(childSessionId: string, failed: boolean, error?: string): Generator<EngineOutput> {
		const child = this.children.get(childSessionId);
		if (!child || !this.pendingSubagents.has(child.callId)) return;
		this.pendingSubagents.delete(child.callId);

		const content = child.lastText || error || (failed ? 'The subagent failed.' : 'The subagent finished.');
		yield* this.stopStream();
		yield convertToolResult(child.callId, content, failed, this.model, this.sessionId);
		yield* this.startStream();
		// When the parent already went idle waiting on this child, Open Code wakes
		// it with the child's result; that run's end is the turn's end.
	}
}
