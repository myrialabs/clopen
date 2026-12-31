/**
 * When a turn's tools were running.
 *
 * The disk says WHAT changed (turn-changes.ts). It cannot say who changed it,
 * and an undo must know: the user may save a file while the AI works, and two
 * chats may run in the same folder at once and both see the same file move.
 * Naming files per tool could never settle it: a shell command, a build
 * script, an MCP tool or a tool that does not exist yet writes files no tool
 * input names.
 *
 * Time can. Every tool call, whatever it is, runs between its call and its
 * result, and a file written by it carries a time inside that span. So the
 * question "did this turn write it" becomes "was one of its tools running when
 * it was written" — one rule for every tool.
 *
 * A window opens at the engine's LAST output before the call, not at the call
 * itself. Some engines (Codex) only report a command once it has finished, so
 * the call and its result arrive together; the silence before them is when
 * the command actually ran.
 */

/** Filesystem timestamps are coarse on some volumes; a write this close counts. */
const WINDOW_SLACK_MS = 1000;

/** How much of a turn's tool inputs is kept to look file names up in. */
const MAX_INPUT_CHARS = 2_000_000;

/** The window of work the engine runs in the background, beside any call's. */
const BACKGROUND = Symbol('background');

interface ContentBlock {
	type?: string;
	id?: string;
	toolUseId?: string;
	input?: unknown;
}

/** The part of an engine output this reads: its type, content blocks and background tasks. */
export interface ObservedOutput {
	type: string;
	content?: unknown;
	tasks?: unknown;
}

function blocksOf(output: ObservedOutput): ContentBlock[] {
	return Array.isArray(output.content) ? (output.content as ContentBlock[]) : [];
}

export class TurnActivity {
	private lastOutputAt: number;
	private readonly open = new Map<string | symbol, number>();
	private readonly windows: Array<{ start: number; end: number }> = [];
	private inputs = '';

	constructor(startedAt: number) {
		this.lastOutputAt = startedAt;
	}

	/** A turn known only from when it began to when it was last seen working. */
	static between(start: number, end: number): TurnActivity {
		const activity = new TurnActivity(start);
		activity.windows.push({ start, end });
		return activity;
	}

	/** Feed every engine output of the turn, in order. */
	observe(output: ObservedOutput, now = Date.now()): void {
		if (output.type === 'assistant') {
			for (const block of blocksOf(output)) {
				if (block.type !== 'tool_use' || !block.id || this.open.has(block.id)) continue;
				this.open.set(block.id, this.lastOutputAt);
				if (block.input !== undefined && this.inputs.length < MAX_INPUT_CHARS) {
					this.inputs += `${JSON.stringify(block.input)}\n`;
				}
			}
		} else if (output.type === 'user') {
			for (const block of blocksOf(output)) {
				if (block.type === 'tool_result' && block.toolUseId) this.close(block.toolUseId, now);
			}
		} else if (output.type === 'background_work') {
			if (Array.isArray(output.tasks) && output.tasks.length > 0) {
				if (!this.open.has(BACKGROUND)) this.open.set(BACKGROUND, this.lastOutputAt);
			} else {
				this.close(BACKGROUND, now);
			}
		}
		this.lastOutputAt = now;
	}

	private close(key: string | symbol, now: number): void {
		const start = this.open.get(key);
		if (start === undefined) return;
		this.windows.push({ start, end: now });
		this.open.delete(key);
	}

	/** Whether a tool, or background work, is running right now. */
	get isBusy(): boolean {
		return this.open.size > 0;
	}

	/**
	 * Whether one of this turn's tools was running at `time` (epoch ms). A call
	 * still waiting for its result counts as running — an interrupted tool
	 * never sends one.
	 */
	wasRunningAt(time: number): boolean {
		for (const window of this.windows) {
			if (time >= window.start - WINDOW_SLACK_MS && time <= window.end + WINDOW_SLACK_MS) return true;
		}
		for (const start of this.open.values()) {
			if (time >= start - WINDOW_SLACK_MS) return true;
		}
		return false;
	}

	/** Whether one of this turn's tool calls names the file. */
	mentions(relativePath: string): boolean {
		return this.inputs.includes(relativePath) || this.inputs.includes(relativePath.replaceAll('/', '\\\\'));
	}
}
