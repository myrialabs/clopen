/**
 * Who last changed each line, drawn into a Monaco editor.
 *
 * Two views over one `git blame`:
 * - the line under the cursor carries its author, age and commit subject
 *   after the code, faint, the way GitLens does — always on;
 * - "full file" puts a column in the gutter instead, before the line numbers,
 *   with the author and age on the first line of each run of lines from the
 *   same commit. In the gutter and not in the text: a column in the text
 *   pushes the code away from its indent guides and breaks wrapped lines.
 *
 * Hovering either shows the commit; clicking it opens the file's history at
 * that commit. The text blamed is the editor's own (`--contents`), so the
 * lines match what is on screen, unsaved edits included: those come back as
 * "not committed yet". While an edit waits for the next blame, the column
 * moves with the text (each line is tracked by a decoration) and the cursor
 * line's note is hidden, since its line number may now point at another
 * line's author.
 */

import { rem } from '$frontend/utils/rem';
import type * as Monaco from 'monaco-editor';
import type { editor, IDisposable } from 'monaco-editor';
import type { GitBlame, GitBlameCommit } from '$shared/types/git';
import { shortRelativeTime } from '$frontend/utils/relative-time';
import { debug } from '$shared/utils/logger';
import { escapeHtml } from '$frontend/utils/terminal-formatter';
import { setGutterWidth } from '$frontend/components/common/editor/gutter-width';

/** Author and age in the full-file column, in characters. */
const AUTHOR_WIDTH = 16;
const AGE_WIDTH = 8;
/** On a narrow panel the age goes and the author shortens; hovering still says both. */
const NARROW_AUTHOR_WIDTH = 10;
const NARROW_PANEL_REM = 37;
/** Edits settle this long before the buffer is blamed again. */
const EDIT_DEBOUNCE_MS = 1000;
const OPEN_COMMIT_COMMAND = 'clopen.blame.openCommit';
const NBSP = '\u00a0';

let commandRegistered = false;
let openCommitHandler: ((path: string, hash: string) => void) | null = null;

export interface BlameControllerOptions {
	/** Blame the given text; null when the file has no history to blame. */
	fetch: (contents: string) => Promise<GitBlame | null>;
	/** Workspace-relative path of the file, for opening its history. */
	path: string;
	onOpenCommit: (path: string, hash: string) => void;
	/** Called whenever blame becomes available or unavailable. */
	onAvailability?: (available: boolean) => void;
}

function escapeMarkdown(text: string): string {
	return text.replace(/[\\`*_{}[\]()#+\-.!<>|~]/g, '\\$&');
}

function authorLabel(commit: GitBlameCommit): string {
	return commit.uncommitted ? 'Not committed yet' : commit.author || 'Unknown';
}

function ageLabel(commit: GitBlameCommit): string {
	return commit.uncommitted ? '' : shortRelativeTime(new Date(commit.time).toISOString());
}

function fit(text: string, width: number): string {
	return text.length > width ? `${text.slice(0, width - 1)}…` : text;
}

export class BlameController {
	private blame: GitBlame | null = null;
	private fullFile = false;
	/** The buffer changed since the last blame; the cursor note waits. */
	private stale = false;
	private generation = 0;
	private editTimer: ReturnType<typeof setTimeout> | null = null;
	private lineDecorations: string[] = [];
	/** One per blamed line, in line order: carries the hover and follows the line through edits. */
	private columnDecorations: string[] = [];
	/** The commit index each decoration in `columnDecorations` stands for. */
	private columnCommits: number[] = [];
	private columnLineCount = 0;
	private columnNarrow = false;
	private subscriptions: IDisposable[] = [];
	private disposed = false;

	constructor(
		private readonly monaco: typeof Monaco,
		private readonly editor: editor.IStandaloneCodeEditor,
		private readonly options: BlameControllerOptions
	) {
		// One command for every editor; the link carries the file and commit.
		openCommitHandler = options.onOpenCommit;
		if (!commandRegistered) {
			commandRegistered = true;
			monaco.editor.addCommand({
				id: OPEN_COMMIT_COMMAND,
				run: (_accessor, path: string, hash: string) => openCommitHandler?.(path, hash)
			});
		}

		this.subscriptions.push(
			editor.onDidChangeCursorPosition(() => this.paintCursorLine()),
			editor.onDidFocusEditorText(() => this.paintCursorLine()),
			editor.onDidLayoutChange(() => {
				if (this.columnDecorations.length > 0 && this.isNarrow() !== this.columnNarrow) this.paintGutter();
			}),
			editor.onMouseDown((event) => this.handleMouseDown(event))
		);
	}

	setFullFile(on: boolean): void {
		if (this.fullFile === on) return;
		this.fullFile = on;
		this.paintColumn();
		this.paintCursorLine();
	}

	/** Blame the buffer now — on open, and when HEAD may have moved. */
	refresh(): void {
		if (this.editTimer) clearTimeout(this.editTimer);
		this.editTimer = null;
		void this.load();
	}

	/** The buffer was edited: blame it again once typing pauses. */
	contentChanged(): void {
		this.stale = true;
		this.paintCursorLine();
		// Only a line added or removed moves the authors.
		if (this.columnDecorations.length > 0 && this.editor.getModel()?.getLineCount() !== this.columnLineCount) {
			this.paintGutter();
		}
		if (this.editTimer) clearTimeout(this.editTimer);
		this.editTimer = setTimeout(() => {
			this.editTimer = null;
			void this.load();
		}, EDIT_DEBOUNCE_MS);
	}

	dispose(): void {
		this.disposed = true;
		if (this.editTimer) clearTimeout(this.editTimer);
		for (const subscription of this.subscriptions) subscription.dispose();
		this.subscriptions = [];
		// The editor may already be gone with its decorations.
		try {
			this.editor.removeDecorations([...this.lineDecorations, ...this.columnDecorations]);
		} catch {
			// Disposed editor — nothing left to clean.
		}
	}

	private async load(): Promise<void> {
		const model = this.editor.getModel();
		if (!model || this.disposed) return;
		const generation = ++this.generation;
		const versionId = model.getAlternativeVersionId();
		try {
			const blame = await this.options.fetch(model.getValue());
			if (this.disposed || generation !== this.generation) return;
			// Typed again while git ran: these lines are already out of date.
			if (this.editor.getModel() !== model || model.getAlternativeVersionId() !== versionId) return;
			this.blame = blame;
			this.stale = false;
			this.options.onAvailability?.(blame !== null);
		} catch (err) {
			if (this.disposed || generation !== this.generation) return;
			debug.warn('git', 'Blame failed:', err);
			this.blame = null;
			this.options.onAvailability?.(false);
		}
		this.paintColumn();
		this.paintCursorLine();
	}

	private commitAt(line: number): { commit: GitBlameCommit; index: number } | null {
		const index = this.blame?.lines[line - 1];
		if (index === undefined || !this.blame) return null;
		const commit = this.blame.commits[index];
		return commit ? { commit, index } : null;
	}

	private hover(commit: GitBlameCommit): Monaco.IMarkdownString {
		if (commit.uncommitted) {
			return { value: '**Not committed yet** — this line only exists in your working copy.' };
		}
		const when = new Date(commit.time);
		const args = encodeURIComponent(JSON.stringify([this.options.path, commit.hash]));
		return {
			value: [
				`**${escapeMarkdown(commit.author)}** ${escapeMarkdown(`<${commit.authorEmail}>`)}`,
				`${escapeMarkdown(when.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }))} · ${escapeMarkdown(ageLabel(commit))}`,
				'',
				escapeMarkdown(commit.summary),
				'',
				`[View this change](command:${OPEN_COMMIT_COMMAND}?${args}) · \`${commit.hash.slice(0, 7)}\``
			].join('\n\n'),
			isTrusted: true
		};
	}

	/** The note after the cursor's line. Not in full-file mode, which already says it. */
	private paintCursorLine(): void {
		if (this.disposed) return;
		const position = this.editor.getPosition();
		const model = this.editor.getModel();
		const found = position && !this.stale && !this.fullFile ? this.commitAt(position.lineNumber) : null;
		if (!found || !model || !position) {
			this.lineDecorations = this.editor.deltaDecorations(this.lineDecorations, []);
			return;
		}
		const { commit, index } = found;
		const end = model.getLineMaxColumn(position.lineNumber);
		const text = commit.uncommitted
			? 'Not committed yet'
			: `${authorLabel(commit)}, ${ageLabel(commit)} • ${commit.summary}`;
		this.lineDecorations = this.editor.deltaDecorations(this.lineDecorations, [{
			range: new this.monaco.Range(position.lineNumber, end, position.lineNumber, end),
			options: {
				hoverMessage: this.hover(commit),
				// The range is empty; without this Monaco never shows its hover.
				showIfCollapsed: true,
				// The gap is a piece of its own, so a click in it lands at the end
				// of the line like any click past the code; only the note is a link.
				before: {
					content: NBSP.repeat(4),
					cursorStops: this.monaco.editor.InjectedTextCursorStops.None
				},
				after: {
					content: text,
					inlineClassName: `blame-inline blame-ref-${index}`,
					cursorStops: this.monaco.editor.InjectedTextCursorStops.None
				}
			}
		}]);
	}

	/** The column in the gutter, labelled at the start of each run from one commit. */
	private paintColumn(): void {
		if (this.disposed) return;
		if (!this.fullFile || !this.blame) {
			if (this.columnDecorations.length === 0) return;
			this.columnDecorations = this.editor.deltaDecorations(this.columnDecorations, []);
			this.columnCommits = [];
			setGutterWidth(this.editor, { column: 0 });
			this.editor.updateOptions({ lineNumbers: 'on' });
			return;
		}
		const decorations: editor.IModelDeltaDecoration[] = [];
		this.columnCommits = [];
		const lineCount = this.editor.getModel()?.getLineCount() ?? 0;
		// One hover per commit, shared by its lines — a long file has few commits.
		const hovers = new Map<number, Monaco.IMarkdownString>();
		for (let line = 1; line <= Math.min(lineCount, this.blame.lines.length); line++) {
			const index = this.blame.lines[line - 1];
			const commit = this.blame.commits[index];
			if (!commit) continue;
			const hover = hovers.get(index) ?? this.hover(commit);
			hovers.set(index, hover);
			decorations.push({
				range: new this.monaco.Range(line, 1, line, this.editor.getModel()?.getLineMaxColumn(line) ?? 1),
				options: {
					lineNumberHoverMessage: hover,
					// A line inserted right above must not take this one's author.
					stickiness: this.monaco.editor.TrackedRangeStickiness.NeverGrowsWhenTypingAtEdges
				}
			});
			this.columnCommits.push(index);
		}
		this.columnDecorations = this.editor.deltaDecorations(this.columnDecorations, decorations);
		this.paintGutter();
	}

	private isNarrow(): boolean {
		return this.editor.getLayoutInfo().width < rem(NARROW_PANEL_REM);
	}

	/** Draw the labels beside the lines their decorations are on now. */
	private paintGutter(): void {
		const model = this.editor.getModel();
		if (this.disposed || !model || !this.blame) return;
		const commits = this.blame.commits;
		const commitOfLine = new Map<number, number>();
		this.columnDecorations.forEach((id, position) => {
			const range = model.getDecorationRange(id);
			if (range) commitOfLine.set(range.startLineNumber, this.columnCommits[position]);
		});
		this.columnLineCount = model.getLineCount();
		this.columnNarrow = this.isNarrow();
		const authorWidth = this.columnNarrow ? NARROW_AUTHOR_WIDTH : AUTHOR_WIDTH;
		// Room for the padding and the gap between the two as well.
		const column = this.columnNarrow ? authorWidth + 2 : authorWidth + AGE_WIDTH + 3;
		const withAge = !this.columnNarrow;

		setGutterWidth(this.editor, { column });
		// Monaco puts what this returns into the page as HTML, so names are escaped.
		this.editor.updateOptions({
			lineNumbers: (line) => {
				const index = commitOfLine.get(line);
				const commit = index === undefined ? undefined : commits[index];
				if (!commit) return String(line);
				const head = commitOfLine.get(line - 1) !== index;
				const classes = `blame-column blame-ref-${index}${head ? ' blame-column-head' : ''}${commit.uncommitted ? ' blame-column-uncommitted' : ''}`;
				const label = head
					? `<span class="blame-ref-${index}">${escapeHtml(fit(authorLabel(commit), authorWidth))}</span>${withAge ? `<span class="blame-ref-${index}">${escapeHtml(ageLabel(commit))}</span>` : ''}`
					: '';
				return `<span class="${classes}" style="width:${column - 1}ch">${label}</span>${line}`;
			}
		});
	}

	private handleMouseDown(event: editor.IEditorMouseEvent): void {
		if (!event.event.leftButton || !this.blame) return;
		const match = String(event.target.element?.className ?? '').match(/\bblame-ref-(\d+)\b/);
		if (!match) return;
		const commit = this.blame.commits[Number(match[1])];
		if (!commit || commit.uncommitted) return;
		event.event.preventDefault();
		this.options.onOpenCommit(this.options.path, commit.hash);
	}
}
