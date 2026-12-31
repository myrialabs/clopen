<script lang="ts">
	/**
	 * Everything this chat changed, to look through, correct and take back.
	 *
	 * It opens on the result: each file once, before the chat against now. The
	 * second tab answers the other question, what one message did. Both come from
	 * the same turns, so neither can be more current than the other.
	 *
	 * The diff is editable only while it is the truth on disk: when the file
	 * still reads exactly as the chat left it (or as it was last saved from here)
	 * and no running reply is changing it. Anywhere else, saving would write an
	 * old version over newer work, so the view says why it is read-only and where
	 * the newer version is.
	 */
	import { untrack } from 'svelte';
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import MonacoDiffEditor from '$frontend/components/common/editor/MonacoDiffEditor.svelte';
	import ViewHeader from '$frontend/components/common/overlay/ViewHeader.svelte';
	import { viewport } from '$frontend/stores/ui/viewport.svelte';
	import EditorHeader from '$frontend/components/common/editor/EditorHeader.svelte';
	import { layoutAction, saveAction, secretsAction, type HeaderAction } from '$frontend/components/common/editor/header-actions';
	import { hasSecrets } from '$frontend/components/files/secret-mask';
	import { NO_CHANGES, type ChangeControls, type ChangeState } from '$frontend/components/common/editor/editor-changes';
	import { detectLanguageFromFilename } from '$frontend/components/common/editor/monaco-languages';
	import { getFileIcon } from '$frontend/utils/file-icon-mappings';
	import { projectState } from '$frontend/stores/core/projects.svelte';
	import { getSessionProcessState } from '$frontend/stores/core/app.svelte';
	import { gitStatusState } from '$frontend/stores/features/git-status.svelte';
	import { revealFile } from '$frontend/stores/ui/file-peek.svelte';
	import { settings, updateSettings } from '$frontend/stores/features/settings.svelte';
	import { showConfirm } from '$frontend/stores/ui/dialog.svelte';
	import { showError } from '$frontend/stores/ui/notification.svelte';
	import {
		aiChangesState,
		turnId,
		requestAiReveal,
		type ChangeTotals,
		type NetFileChange,
		type TurnChanges,
		type TurnFileChange
	} from '$frontend/stores/features/ai-changes.svelte';
	import { redoChangedFile, undoChangedFile } from '$frontend/services/snapshot/undo-file';
	import ws from '$frontend/utils/ws';
	import { rem } from '$frontend/utils/rem';
	import { debug } from '$shared/utils/logger';
	import { toAbsolutePath } from '$frontend/utils/ai-change-index';
	import { acquireFileWatch } from '$frontend/utils/file-watch';
	import { saveShortcut } from '$frontend/utils/save-shortcut';
	import type { IconName } from '$shared/types/ui/icons';
	import ChangesList from './ChangesList.svelte';
	import { changeIn, fileNameOf, messageMeta, messageName, pathTitle } from './change-labels';
	import type { ChangesTab, Selection } from './changes-selection';

	interface Props {
		/** Session to describe. Defaults to whatever the store already holds. */
		sessionId: string | undefined;
		/** Absolute path to select on open, if the caller came from a file. */
		focusPath?: string | null;
		onClose?: () => void;
		/** Close the dialog when jumping out to the editor. */
		onNavigateAway?: () => void;
	}

	const { sessionId, focusPath = null, onClose, onNavigateAway }: Props = $props();

	let tab = $state<ChangesTab>('all');
	/** A phone shows one pane at a time: the list, then the diff with a way back. */
	const isNarrow = $derived(viewport.isPhone);
	let search = $state('');
	let uncommittedOnly = $state(false);
	let selected = $state<Selection | null>(null);
	let diff = $state<{ before: string; after: string; isBinary: boolean } | null>(null);
	/** Secrets stay covered until asked, again for every file opened. */
	let hideSecrets = $state(true);
	let secretsPath: string | null = null;
	$effect(() => {
		const path = selected?.file.path ?? null;
		if (path === secretsPath) return;
		secretsPath = path;
		hideSecrets = true;
	});
	let diffLoading = $state(false);
	let diffError = $state<string | null>(null);

	/**
	 * Why the open diff cannot be edited, when it cannot.
	 * - running: the agent is still writing this file.
	 * - changed-later: a later message of this chat changed it again.
	 * - changed-since: it changed on disk some other way.
	 * - conflict: it changed on disk while it was being edited here.
	 */
	type ReadOnlyReason = 'running' | 'changed-later' | 'changed-since' | 'conflict';

	/** The disk version the editable diff is based on; null when read-only. */
	let live = $state<{ content: string; modified: string } | null>(null);
	let readOnlyReason = $state<ReadOnlyReason | null>(null);
	/** What the editor holds right now, once it has been touched. */
	let draft = $state<string | null>(null);
	let saving = $state(false);
	const dirty = $derived(!!live && draft !== null && draft !== live.content);
	/** The diff can be edited and saved right now. */
	const editable = $derived(!!live && !!diff && readOnlyReason !== 'conflict');

	let diffEditor = $state<MonacoDiffEditor | null>(null);
	let changeState = $state<ChangeState>(NO_CHANGES);
	const changeControls = $derived<ChangeControls>({
		previous: () => diffEditor?.previousChange(),
		next: () => diffEditor?.nextChange(),
		...(editable && { discard: () => diffEditor?.discardChange(), discardLabel: 'Revert' }),
		...(editable && (changeState.canUndo || changeState.canRedo) && {
			undo: () => diffEditor?.undo(),
			redo: () => diffEditor?.redo()
		})
	});

	/**
	 * Content last saved from this view, by path. A save makes the disk differ
	 * from what the chat left, and without this the file would turn read-only
	 * the moment the user looked at another one and came back.
	 */
	const savedHere = new Map<string, string>();

	/** Guards every async read: only the newest request may land. */
	let loadToken = 0;

	/** A session other than the one the store holds. */
	let foreign = $state<{ turns: TurnChanges[]; net: ChangeTotals; netFiles: NetFileChange[] }>({
		turns: [],
		net: { filesChanged: 0, insertions: 0, deletions: 0 },
		netFiles: []
	});
	let foreignLoading = $state(false);

	const isStoreSession = $derived(!!sessionId && sessionId === aiChangesState.sessionId);
	const turns = $derived(isStoreSession ? aiChangesState.turns : foreign.turns);
	const netFiles = $derived(isStoreSession ? aiChangesState.netFiles : foreign.netFiles);
	const totals = $derived(isStoreSession ? aiChangesState.net : foreign.net);
	const loading = $derived(isStoreSession ? aiChangesState.loading : foreignLoading);
	const chatRunning = $derived(!!sessionId && getSessionProcessState(sessionId).isLoading);

	$effect(() => {
		if (!sessionId || isStoreSession) return;
		const target = sessionId;
		foreignLoading = true;
		ws.http('snapshot:list-turn-changes', { sessionId: target })
			.then((response) => {
				if (sessionId === target) foreign = response as typeof foreign;
			})
			.catch((error) => debug.error('snapshot', 'Failed to load turn changes:', error))
			.finally(() => (foreignLoading = false));
	});

	const projectRoot = $derived(projectState.currentProject?.path ?? '');

	function absolutePathOf(relativePath: string): string {
		return projectRoot ? toAbsolutePath(projectRoot, relativePath) : relativePath;
	}

	/** Only for the chat being worked in: the files on disk belong to its project. */
	const canReadWorkingTree = $derived(isStoreSession && !!projectRoot);

	// ── Filters ──

	const query = $derived(search.trim().toLowerCase());

	/** Neither staged nor committed yet. */
	function isUncommitted(path: string): boolean {
		return !gitStatusState.isRepo || gitStatusState.unstagedSet.has(absolutePathOf(path));
	}

	function matches(file: TurnFileChange, messages: TurnChanges[]): boolean {
		if (uncommittedOnly && canReadWorkingTree && !isUncommitted(file.path)) return false;
		// What a user remembers of a change is usually what they asked for.
		return !query
			|| file.path.toLowerCase().includes(query)
			|| !!file.oldPath?.toLowerCase().includes(query)
			|| messages.some((turn) => turn.promptText.toLowerCase().includes(query));
	}

	const messagesOf = (file: TurnFileChange) => turns.filter((turn) => !!changeIn(turn, file));

	const visibleFiles = $derived(netFiles.filter((file) => matches(file, query ? messagesOf(file) : [])));
	const visibleTurns = $derived(
		turns
			.map((turn) => ({ turn, files: turn.files.filter((file) => matches(file, [turn])) }))
			.filter((entry) => entry.files.length > 0)
	);

	/** The list on screen, top to bottom. */
	const order = $derived<Selection[]>(
		tab === 'all'
			? visibleFiles.map((file) => ({ turn: null, file }))
			: visibleTurns.flatMap(({ turn, files }) => files.map((file) => ({ turn, file })))
	);
	const nextFile = $derived.by(() => {
		const current = selected;
		const index = current ? order.findIndex((entry) => isSame(entry, current)) : -1;
		return order[index + 1] ?? null;
	});

	// Hold a file watch while this view is open: it can be opened with the Files
	// and Git panels both closed, where nothing else would be holding one.
	$effect(() => {
		if (!canReadWorkingTree) return;
		return acquireFileWatch(projectRoot);
	});

	// ── Selection ──

	const keyOf = (turn: TurnChanges | null) => (turn ? turnId(turn) : null);
	const isSame = (a: Selection, b: Selection) => keyOf(a.turn) === keyOf(b.turn) && a.file.path === b.file.path;
	/** The one everything-the-chat-did entry of the open file, which undo is about. */
	const netFile = $derived(selected?.turn === null ? (netFiles.find((file) => file.path === selected?.file.path) ?? null) : null);

	/** What the open diff was read from; another value means it has to be read again. */
	let loadedState = '';
	function stateOf({ turn, file }: Selection): string {
		if (turn) return turn.checkpointMessageId ?? turn.timestamp;
		const running = turns.some((entry) => entry.checkpointMessageId === null && !!changeIn(entry, file));
		return `${(file as NetFileChange).version} ${running}`;
	}

	// Open on the file the caller pointed at, or else on the first one to look at.
	let opened = false;
	$effect(() => {
		if (opened || turns.length === 0) return;
		untrack(() => {
			opened = true;
			const isFocus = (file: TurnFileChange) =>
				absolutePathOf(file.path) === focusPath || (!!file.oldPath && absolutePathOf(file.oldPath) === focusPath);
			if (focusPath) {
				const file = netFiles.find(isFocus);
				if (file) return select({ turn: null, file });
				for (const turn of turns) {
					const changed = turn.files.find(isFocus);
					if (!changed) continue;
					tab = 'message';
					return select({ turn, file: changed });
				}
			}
			const first = netFiles[0];
			if (first && !isNarrow) select({ turn: null, file: first });
		});
	});

	// Keep the open file pointing at what the list says now. The chat goes on
	// while the view is open: the file moves with the running reply, a reply that
	// ended turns into a message, an undo takes the file off the list.
	$effect(() => {
		void turns;
		void netFiles;
		untrack(() => {
			if (!selected || loading) return;
			const now = currentOf(selected);
			if (now) {
				selected = now;
				if (!dirty && stateOf(now) !== loadedState) void follow();
				return;
			}
			if (dirty) return;
			const fallback = isNarrow || selected.turn ? undefined : (visibleFiles.find((file) => file.path > selected!.file.path) ?? visibleFiles.at(-1));
			if (fallback) return select({ turn: null, file: fallback });
			selected = null;
			diff = null;
			resetEditing();
		});
	});

	/** The same file as the list has it now; null when it is no longer there. */
	function currentOf({ turn, file }: Selection): Selection | null {
		if (!turn) {
			const now = netFiles.find((entry) => entry.path === file.path) ?? netFiles.find((entry) => entry.oldPath === file.path);
			return now ? { turn: null, file: now } : null;
		}
		const same = turns.find((entry) => keyOf(entry) === keyOf(turn));
		const now = same && changeIn(same, file);
		if (now) return { turn: same, file: now };
		// The running reply settled: follow the file into the message it became.
		if (turn.checkpointMessageId !== null) return null;
		for (const entry of turns) {
			const settled = changeIn(entry, file);
			if (settled) return { turn: entry, file: settled };
		}
		return null;
	}

	/** The path being re-read, and whether it moved meanwhile. */
	let following: string | null = null;
	let followAgain = false;

	/**
	 * Re-read the open file, one read at a time. On a slow connection the file
	 * moves again before a read is back, and starting over each time would never
	 * show anything.
	 */
	async function follow() {
		if (!selected) return;
		const { path } = selected.file;
		if (following === path) {
			followAgain = true;
			return;
		}
		following = path;
		followAgain = false;
		await loadDiff(selected, true);
		if (following !== path) return;
		following = null;
		if (followAgain && selected?.file.path === path) void follow();
	}

	function select(selection: Selection) {
		selected = selection;
		void loadDiff(selection);
	}

	/** Leaving an edited diff drops the edits — only after asking. */
	async function confirmDiscard(): Promise<boolean> {
		if (!dirty) return true;
		// One question at a time: Escape answers the dialog AND reaches the
		// modal behind it, and a second ask would orphan the first one's answer.
		pendingDiscard ??= showConfirm({
			title: 'Discard unsaved edits?',
			message: `Your edits to ${fileNameOf(selected?.file.path ?? '')} have not been saved.`,
			type: 'warning',
			confirmText: 'Discard',
			cancelText: 'Keep editing'
		}).finally(() => {
			pendingDiscard = null;
		});
		return pendingDiscard;
	}
	let pendingDiscard: Promise<boolean> | null = null;

	/** A selection the user asked for, as opposed to one the view follows. */
	async function pick(selection: Selection) {
		if (selected && isSame(selected, selection)) return;
		if (!(await confirmDiscard())) return;
		tab = selection.turn ? 'message' : 'all';
		select(selection);
	}

	/** The other reading of the same file: what the whole chat did, or the last message that touched it. */
	async function switchTab(next: ChangesTab) {
		if (next === tab) return;
		if (selected) {
			const { file } = selected;
			const turn = turns.find((entry) => !!changeIn(entry, file));
			const net = netFiles.find((entry) => entry.path === file.path);
			const other = next === 'all' ? net && { turn: null, file: net } : turn && { turn, file: changeIn(turn, file)! };
			if (other) return pick(other);
		}
		tab = next;
	}

	async function backToList() {
		if (!(await confirmDiscard())) return;
		selected = null;
		resetEditing();
	}

	/** A phone's way back: from the file to the list, from there out. */
	export function back() {
		if (isNarrow && selected) void backToList();
		else void requestClose();
	}

	/** Close the dialog, asking first when there are edits to lose. */
	export async function requestClose() {
		if (!(await confirmDiscard())) return;
		onClose?.();
	}

	// ── The diff ──

	function resetEditing() {
		live = null;
		readOnlyReason = null;
		draft = null;
		changeState = NO_CHANGES;
	}

	/** The newest message after the open one that changed the file again. */
	const laterTurn = $derived.by(() => {
		if (!selected?.turn) return null;
		const index = turns.findIndex((turn) => keyOf(turn) === keyOf(selected!.turn));
		for (const turn of turns.slice(0, Math.max(0, index))) {
			const file = changeIn(turn, selected.file);
			if (file) return { turn, file };
		}
		return null;
	});

	/** What the diff's right side shows, and whether it can be edited. */
	interface RightSide {
		after: string;
		live?: { content: string; modified: string };
		reason?: ReadOnlyReason;
	}

	/**
	 * Decide whether the diff can be edited, by comparing what the chat left
	 * with what is on disk now.
	 */
	async function resolveLive({ turn, file }: Selection, after: string, running: boolean): Promise<RightSide> {
		if (!canReadWorkingTree || file.status === 'deleted') return { after };
		if (running) return { after, reason: 'running' };

		const disk = await ws.http('files:read-file', { file_path: absolutePathOf(file.path) });
		const content = disk.content ?? '';
		if (!disk.isBinary && (content === after || content === savedHere.get(file.path))) {
			return { after: content, live: { content, modified: disk.modified } };
		}
		return { after, reason: turn && laterTurn ? 'changed-later' : 'changed-since' };
	}

	async function readSides({ turn, file }: Selection): Promise<{ before: string | null; after: string | null; isBinary: boolean; running: boolean }> {
		const paths = { ...(file.oldPath ? { oldPath: file.oldPath } : {}) };
		if (!turn) {
			const sides = await ws.http('snapshot:read-net-file', { sessionId: sessionId ?? '', path: file.path, ...paths });
			return { ...sides, isBinary: file.isBinary };
		}
		const sides = await ws.http('snapshot:read-turn-file', {
			filePath: file.path,
			...paths,
			...(turn.checkpointMessageId ? { messageId: turn.checkpointMessageId } : { sessionId: sessionId ?? '' })
		});
		return { ...sides, running: turn.checkpointMessageId === null };
	}

	async function saveDraft() {
		if (!selected || !live || !dirty || saving || draft === null || readOnlyReason === 'conflict') return;
		const path = selected.file.path;
		const content = draft;
		saving = true;
		try {
			const response = await ws.http('files:write-file', {
				filePath: absolutePathOf(path),
				content,
				baseModified: live.modified
			});
			savedHere.set(path, content);
			if (selected?.file.path === path) live = { content, modified: response.modified };
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			if (message.includes('FILE_CONFLICT')) {
				readOnlyReason = 'conflict';
				showError('Not saved', 'The file changed on disk while you were editing it.');
			} else {
				debug.error('snapshot', 'Failed to save from the changes view:', error);
				showError('Not saved', message);
			}
		} finally {
			saving = false;
		}
	}

	/**
	 * Read both sides of one file's change. `update` re-reads the diff already on
	 * screen, whose file is still moving: it stays there until the new version
	 * arrives, so following a running reply never blinks or loses the place.
	 */
	async function loadDiff(selection: Selection, update = false) {
		// A late reply for a file the user has moved off must not land on the
		// diff they are looking at now.
		const token = ++loadToken;
		const { file } = selection;
		loadedState = stateOf(selection);
		const keep = update && !!diff && !file.isBinary && file.contentAvailable;
		if (!keep) {
			diff = null;
			diffError = null;
			resetEditing();
		}

		if (file.isBinary || !file.contentAvailable) {
			diffLoading = false;
			return;
		}

		diffLoading = !keep;
		try {
			const sides = await readSides(selection);
			if (token !== loadToken) return;
			if (sides.before === null && sides.after === null) {
				diff = null;
				resetEditing();
				diffError = 'This version is no longer stored.';
				return;
			}
			const right = await resolveLive(selection, sides.after ?? '', sides.running).catch((error): RightSide => {
				// Not being able to read the disk costs the editing, not the diff.
				debug.warn('snapshot', 'Could not compare with the file on disk:', error);
				return { after: sides.after ?? '' };
			});
			// Edits typed while the new version was on its way are not thrown away.
			if (token !== loadToken || (keep && dirty)) return;
			live = right.live ?? null;
			readOnlyReason = right.reason ?? null;
			draft = null;
			diff = { before: sides.before ?? '', after: right.after, isBinary: sides.isBinary };
		} catch (error) {
			if (token !== loadToken) return;
			debug.error('snapshot', 'Failed to read a changed file:', error);
			// The version on screen is still the last one that could be read.
			if (keep) return;
			diffError = 'Could not read this version.';
		} finally {
			if (token === loadToken) diffLoading = false;
		}
	}

	// A later message landing on the open file makes the open version old: read
	// it again, so it turns read-only with the reason. Edits in it are left be —
	// saving will report the conflict instead.
	$effect(() => {
		if (!laterTurn) return;
		untrack(() => {
			if (selected && live && !dirty) void loadDiff(selected, true);
		});
	});

	/** Throw the edits away and read the file again. */
	async function reload() {
		if (!selected || !(await confirmDiscard())) return;
		void loadDiff(selected);
	}

	async function openInEditor() {
		if (!selected || !(await confirmDiscard())) return;
		const absolute = absolutePathOf(selected.file.path);
		revealFile(absolute);
		if (selected.turn) requestAiReveal(absolute, turnId(selected.turn));
		onNavigateAway?.();
	}

	let undoing = $state(false);
	async function undoFile() {
		if (!netFile || !sessionId || undoing || !(await confirmDiscard())) return;
		undoing = true;
		try {
			await undoChangedFile(sessionId, netFile);
		} finally {
			undoing = false;
		}
	}

	/** The open file was taken back on its own, and nothing changed it since. */
	const isUndone = $derived(isStoreSession && !!selected && aiChangesState.undone.includes(selected.file.path));

	async function redoFile() {
		if (!selected || !sessionId || undoing) return;
		undoing = true;
		try {
			await redoChangedFile(sessionId, selected.file);
		} finally {
			undoing = false;
		}
	}

	const headerActions = $derived.by<HeaderAction[]>(() => {
		const list: HeaderAction[] = [];
		if (diff && selected && !selected.file.isBinary) {
			list.push({
				id: 'changes-only',
				label: settings.diffChangesOnly ? 'Show the full file' : 'Show only the changes',
				icon: settings.diffChangesOnly ? 'lucide:unfold-vertical' : 'lucide:fold-vertical',
				active: settings.diffChangesOnly,
				onclick: () => updateSettings({ diffChangesOnly: !settings.diffChangesOnly }),
				priority: 5
			});
			if (hasSecrets(selected.file.path, diff.before, diff.after)) {
				list.push(secretsAction({ hidden: hideSecrets, onToggle: () => (hideSecrets = !hideSecrets) }));
			}
			if (!isNarrow) {
				list.push(
					layoutAction({
						sideBySide: settings.gitDiffSideBySide,
						onToggle: () => updateSettings({ gitDiffSideBySide: !settings.gitDiffSideBySide })
					})
				);
			}
		}
		// Only once there is something to save.
		if (editable && (dirty || saving)) list.push(saveAction({ dirty, saving, onSave: saveDraft }));
		if (selected) {
			const { turn: open, file } = selected;
			const net = netFiles.find((entry) => entry.path === file.path);
			list.push({
				id: 'versions',
				label: 'Show changes from',
				icon: 'lucide:history',
				priority: 3,
				choices: [
					...(net ? [{ label: 'The whole chat', checked: !open, onSelect: () => void pick({ turn: null, file: net }) }, { kind: 'separator' as const }] : []),
					...messagesOf(file).map((turn) => ({
						prefix: turn.turnIndex === null ? 'Now' : `#${turn.turnIndex}`,
						label: turn.promptText,
						title: turn.promptText,
						checked: keyOf(turn) === keyOf(open),
						onSelect: () => void pick({ turn, file: changeIn(turn, file)! })
					}))
				]
			});
			if (file.status !== 'deleted' && canReadWorkingTree) {
				list.push({ id: 'open-in-files', label: 'Open in Files', icon: 'lucide:file-symlink', onclick: openInEditor, priority: 4 });
			}
		}
		return list;
	});

	const selectedLanguage = $derived(
		selected ? detectLanguageFromFilename(fileNameOf(selected.file.path)) : 'plaintext'
	);

	// ── The list's width, in rem so it follows Font Size ──

	const WIDTH_KEY = 'clopen-changes-list-width';
	const MIN_WIDTH = 15;
	const MAX_WIDTH = 36;
	const clampWidth = (width: number) => Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, width));
	let listWidth = $state(clampWidth(Number(localStorage.getItem(WIDTH_KEY)) || 20));
	let layoutElement = $state<HTMLDivElement | null>(null);

	function setListWidth(width: number) {
		// The diff keeps at least half of a small window.
		const half = (layoutElement?.clientWidth ?? 0) / rem(1) / 2;
		listWidth = clampWidth(half > 0 ? Math.min(width, half) : width);
		localStorage.setItem(WIDTH_KEY, String(listWidth));
	}

	function dragWidth(event: PointerEvent) {
		const handle = event.currentTarget as HTMLElement;
		if (!handle.hasPointerCapture(event.pointerId) || !layoutElement) return;
		setListWidth((event.clientX - layoutElement.getBoundingClientRect().left) / rem(1));
	}

	function keyWidth(event: KeyboardEvent) {
		if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
		event.preventDefault();
		setListWidth(listWidth + (event.key === 'ArrowRight' ? 1 : -1));
	}

	const footerButton =
		'flex items-center gap-1.5 h-8 pointer-coarse:h-10 px-3 rounded-lg border-none text-xs font-medium whitespace-nowrap cursor-pointer transition-colors disabled:opacity-40 disabled:cursor-not-allowed';
</script>

<!-- Two columns; on a phone the list, then the file picked from it, whose own
     header has the way back. -->
{#if !(isNarrow && selected)}
	<ViewHeader title="Changes in this chat" icon="lucide:sparkles" />
{/if}
<div class="flex flex-1 min-h-0" bind:this={layoutElement}>
	<aside
		class="flex flex-col min-h-0 shrink-0 bg-white dark:bg-slate-900 {isNarrow ? 'w-full' : ''} {isNarrow && selected ? 'hidden' : ''}"
		style:width={isNarrow ? undefined : `${listWidth}rem`}
	>
		<ChangesList
			{tab}
			onTab={(next) => void switchTab(next)}
			files={visibleFiles}
			turns={visibleTurns}
			fileCount={netFiles.length}
			messageCount={turns.filter((turn) => turn.files.length > 0).length}
			{totals}
			{selected}
			onPick={(selection) => void pick(selection)}
			{loading}
			bind:search
			bind:uncommittedOnly
			live={canReadWorkingTree}
		/>
	</aside>

	{#if !isNarrow}
		<!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
		<div
			class="group relative w-px shrink-0 bg-slate-200 dark:bg-slate-800 cursor-col-resize touch-none"
			role="separator"
			aria-orientation="vertical"
			aria-label="Width of the file list"
			aria-valuemin={MIN_WIDTH}
			aria-valuemax={MAX_WIDTH}
			aria-valuenow={Math.round(listWidth)}
			tabindex="0"
			onpointerdown={(event) => event.currentTarget.setPointerCapture(event.pointerId)}
			onpointermove={dragWidth}
			onkeydown={keyWidth}
			ondblclick={() => setListWidth(20)}
		>
			<div class="absolute inset-y-0 -left-1.5 -right-1.5 z-10"></div>
			<div class="absolute inset-y-0 -left-px w-0.5 transition-colors group-hover:bg-violet-400 group-focus-visible:bg-violet-400"></div>
		</div>
	{/if}

	<main
		class="flex-1 min-w-0 flex flex-col bg-slate-50 dark:bg-slate-950 {isNarrow && !selected ? 'hidden' : ''}"
		use:saveShortcut={saveDraft}
	>
		{#if !selected}
			<div class="flex-1 flex flex-col items-center justify-center gap-2 px-6 text-center text-slate-500 dark:text-slate-400">
				<Icon name="lucide:file-diff" class="w-8 h-8 opacity-40" />
				<span class="text-xs">Pick a file to see what changed</span>
				<span class="text-xs opacity-70">Everything that changed on disk while the AI was working</span>
			</div>
		{:else}
			{@const isTextDiff = !!diff && !selected.file.isBinary}
			<EditorHeader
				icon={getFileIcon(fileNameOf(selected.file.path)) as IconName}
				title={`${fileNameOf(selected.file.path)}${dirty ? ' •' : ''}`}
				path={selected.file.path}
				detail={selected.turn ? messageMeta(selected.turn) : undefined}
				changes={isTextDiff ? { state: changeState, controls: changeControls } : undefined}
				actions={headerActions}
				onClose={isNarrow ? backToList : undefined}
			>
				{#snippet meta()}
					{#if selected?.file.oldPath}
						<span class="min-w-0 max-w-48 truncate px-1 text-xs text-slate-400 dark:text-slate-500" title={pathTitle(selected.file)}>from {selected.file.oldPath}</span>
					{/if}
				{/snippet}
			</EditorHeader>

			<!-- Why this diff cannot be edited, and where the newer version is. -->
			{#if (readOnlyReason || isUndone) && diff}
				<div class="flex items-center gap-2 px-3 py-1.5 shrink-0 text-xs border-b border-slate-200 dark:border-slate-800 {readOnlyReason === 'conflict'
					? 'bg-amber-500/10 text-amber-700 dark:text-amber-300'
					: 'bg-slate-100 dark:bg-slate-900/60 text-slate-500 dark:text-slate-400'}"
				>
					<Icon
						name={readOnlyReason === 'running' ? 'lucide:lock' : readOnlyReason === 'conflict' ? 'lucide:triangle-alert' : 'lucide:history'}
						class="w-3.5 h-3.5 shrink-0"
					/>
					<span class="min-w-0 flex-1">
						{#if isUndone}
							You undid this file. This is how the AI left it.
						{:else if readOnlyReason === 'running'}
							Read-only while the AI is working on this file.
						{:else if readOnlyReason === 'changed-later' && laterTurn && selected.turn}
							Changed again by {messageName(laterTurn.turn)}. This is how {messageName(selected.turn)} left it.
						{:else if readOnlyReason === 'conflict'}
							The file changed on disk while you were editing. Your edits were not saved.
						{:else}
							The file has changed on disk since. This is how the AI left it.
						{/if}
					</span>
					{#snippet bannerButton(label: string, run: () => void)}
						<button
							type="button"
							onclick={run}
							class="shrink-0 px-2 h-6 pointer-coarse:h-9 rounded-md border-none bg-transparent font-medium cursor-pointer text-violet-600 dark:text-violet-400 hover:bg-violet-500/10 transition-colors"
						>{label}</button>
					{/snippet}
					{#if isUndone}
						<!-- Redo is in the bar below. -->
					{:else if readOnlyReason === 'changed-later' && laterTurn}
						{@const later = laterTurn}
						{@render bannerButton('View the newer one', () => void pick(later))}
					{:else if readOnlyReason === 'changed-since' && selected.file.status !== 'deleted' && canReadWorkingTree}
						{@render bannerButton('Open current', () => void openInEditor())}
					{:else if readOnlyReason === 'conflict'}
						{@render bannerButton('Reload', () => void reload())}
					{/if}
				</div>
			{/if}

			<div class="flex-1 min-h-0">
				{#if selected.file.isBinary}
					<div class="flex items-center justify-center h-full text-xs text-slate-500 dark:text-slate-400">
						Binary file: there is no text to compare.
					</div>
				{:else if !selected.file.contentAvailable}
					<div class="flex items-center justify-center h-full text-xs text-slate-500 dark:text-slate-400">
						This version is no longer stored.
					</div>
				{:else if diffLoading}
					<div class="flex items-center justify-center h-full">
						<Icon name="lucide:loader-circle" class="w-5 h-5 animate-spin text-slate-400" />
					</div>
				{:else if diffError}
					<div class="flex items-center justify-center h-full text-xs text-slate-500 dark:text-slate-400">
						{diffError}
					</div>
				{:else if diff}
					<MonacoDiffEditor
						bind:this={diffEditor}
						original={diff.before}
						modified={diff.after}
						language={selectedLanguage}
						modifiedPath={selected.file.path}
						{hideSecrets}
						readonly={!editable}
						renderSideBySide={!isNarrow && settings.gitDiffSideBySide}
						hideUnchangedRegions={settings.diffChangesOnly}
						revealFirstChange
						keepPlace
						onChangesUpdate={(state) => (changeState = state)}
						onModifiedChange={(value) => (draft = value)}
						height="100%"
					/>
				{/if}
			</div>

			<!-- What to do with the file, then on to the next one. -->
			<div class="flex items-center gap-2 px-3 py-2 shrink-0 border-t border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900">
				{#if netFile?.contentAvailable && canReadWorkingTree}
					<button
						type="button"
						class="{footerButton} bg-transparent text-slate-600 dark:text-slate-300 hover:text-red-600 dark:hover:text-red-400 hover:bg-red-500/10"
						onclick={undoFile}
						disabled={undoing || chatRunning}
						title={chatRunning ? 'Possible once the AI is done' : 'Put this file back to before this chat'}
					>
						<Icon name="lucide:rotate-ccw" class="w-3.5 h-3.5" />
						Undo file
					</button>
				{:else if isUndone}
					<button
						type="button"
						class="{footerButton} bg-transparent text-slate-600 dark:text-slate-300 hover:bg-slate-500/10"
						onclick={redoFile}
						disabled={undoing || chatRunning}
						title={chatRunning ? 'Possible once the AI is done' : 'You undid this file. Give it the AI\'s changes again'}
					>
						<Icon name="lucide:rotate-cw" class="w-3.5 h-3.5" />
						Redo file
					</button>
				{/if}
				<button
					type="button"
					class="{footerButton} ml-auto bg-violet-600 text-white hover:bg-violet-700"
					onclick={() => nextFile && void pick(nextFile)}
					disabled={!nextFile}
					title={nextFile ? fileNameOf(nextFile.file.path) : 'This is the last file'}
				>
					Next file
					<Icon name="lucide:arrow-right" class="w-3.5 h-3.5" />
				</button>
			</div>
		{/if}
	</main>
</div>
