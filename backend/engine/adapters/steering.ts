/**
 * What a running turn takes in: the messages the user sends while it goes
 * (see AIEngine.steer).
 *
 * Every engine behaves the same from the outside — the stream manager hands a
 * message over only at a step boundary, and the model reads it at its next
 * step — but SDKs differ in how a message gets into a run:
 *
 * - Claude, Copilot, Pi and OpenCode take input while a run goes; Qwen's
 *   process does too, once its turn is stopped. Their adapters feed the
 *   message to it.
 * - Codex, Cline and Grok Build start a run per message. Their adapters stop the
 *   model request that has just started (nothing written yet — the boundary
 *   was the last tool result) and go on from the same session with the
 *   message: `restartingRuns` below.
 *
 * Either way the adapter keeps the handed-over messages in a `RunInbox` until
 * the engine has them, and yields `prompt_accepted` then.
 */

import type { EngineOutput, PromptAcceptedEvent, UserMessage } from '$shared/types/unified';
import type { SteerDelivery } from '../types';

/**
 * Deliveries handed to one run and not yet taken in by its engine. Closed when
 * the run stops taking input; closing is final, so a delivery offered after
 * that is refused and the stream manager starts it as a new turn instead.
 */
export class RunInbox {
	private pending: SteerDelivery[] = [];
	private closed = false;
	private listeners: Array<() => void> = [];

	/** Hand deliveries to the run. False (nothing taken) once it is closed. */
	offer(deliveries: SteerDelivery[]): boolean {
		if (this.closed) return false;
		this.pending.push(...deliveries);
		for (const listener of this.listeners) listener();
		return true;
	}

	/** Called on every offer the run takes. Returns the unsubscribe. */
	onOffer(listener: () => void): () => void {
		this.listeners.push(listener);
		return () => {
			this.listeners = this.listeners.filter((entry) => entry !== listener);
		};
	}

	get hasPending(): boolean {
		return this.pending.length > 0;
	}

	get isClosed(): boolean {
		return this.closed;
	}

	/** Everything offered so far, in order; the inbox is empty after. */
	take(): SteerDelivery[] {
		const taken = this.pending;
		this.pending = [];
		return taken;
	}

	/**
	 * Take no more input. What was offered and not taken is dropped here: the
	 * stream manager still holds it as not accepted and sends it again.
	 */
	close(): void {
		this.closed = true;
		this.pending = [];
		this.listeners = [];
	}
}

/** The `prompt_accepted` events for deliveries the engine has taken in. */
export function acceptedEvents(deliveries: SteerDelivery[]): PromptAcceptedEvent[] {
	return deliveries.map((delivery) => ({ type: 'prompt_accepted', deliveryId: delivery.id }));
}

/**
 * One prompt from several deliveries, for an engine that takes one message at
 * a time. Normally there is only one: the stream manager hands over the next
 * only once the last was accepted.
 */
export function joinDeliveries(deliveries: SteerDelivery[]): UserMessage {
	const [first, ...rest] = deliveries;
	if (rest.length === 0) return first.prompt;
	return {
		...first.prompt,
		content: deliveries.flatMap((delivery, index) =>
			index === 0 ? delivery.prompt.content : [{ type: 'text' as const, text: '\n\n' }, ...delivery.prompt.content]
		)
	};
}

/**
 * The run of an engine that starts one run per message: run the prompt, and
 * when a delivery comes in, stop the run's model request and run the
 * delivery from the same session — until a run ends with nothing waiting.
 *
 * `run` starts one run on the engine's session and yields its output. It
 * must stop when `signal` aborts (this is how a delivery stops it) and keep
 * the session's state so the next call goes on from it. A run that already
 * yielded its `result` has ended its turn: it is not stopped, and the
 * delivery runs after it.
 *
 * A run stopped for a delivery did not end a turn, so its error and its
 * `result` are dropped.
 */
export async function* restartingRuns(options: {
	inbox: RunInbox;
	prompt: UserMessage;
	/** The stream's own signal: aborting it ends everything. */
	signal: AbortSignal;
	run: (prompt: UserMessage, signal: AbortSignal) => AsyncGenerator<EngineOutput, void, unknown>;
}): AsyncGenerator<EngineOutput, void, unknown> {
	const { inbox, signal } = options;
	let prompt = options.prompt;
	try {
		while (!signal.aborted) {
			const step = new AbortController();
			const forwardAbort = () => step.abort();
			signal.addEventListener('abort', forwardAbort, { once: true });
			let turnEnded = false;
			const stopForDelivery = inbox.onOffer(() => {
				if (!turnEnded) step.abort();
			});
			// Offered before this run started (between runs): run it next.
			if (inbox.hasPending) step.abort();

			try {
				for await (const output of options.run(prompt, step.signal)) {
					const steppedAside = step.signal.aborted && !signal.aborted;
					if (steppedAside && output.type === 'result') continue;
					if (output.type === 'result') turnEnded = true;
					yield output;
				}
			} catch (error) {
				if (!step.signal.aborted || signal.aborted) throw error;
			} finally {
				stopForDelivery();
				signal.removeEventListener('abort', forwardAbort);
			}

			if (signal.aborted) return;
			const next = inbox.take();
			if (next.length === 0) return;
			yield* acceptedEvents(next);
			prompt = joinDeliveries(next);
		}
	} finally {
		inbox.close();
	}
}
