/**
 * Notes Store — notes grouped into collections, scoped per project or globally.
 *
 * A note with a `status` is a task: it leaves its collection's list in the
 * Notes tab and shows on the board in the Tasks tab instead. Both tabs work on
 * the same `notes` array, so a note is always in exactly one of them.
 *
 * Moves, pins and priorities show at once and are written behind the user's
 * back; if the server refuses one, the list is fetched again.
 *
 * The server is the source of truth. Scope lives on the collection, never on
 * the note, so there is one answer to "who may read this" per note.
 *
 * Editing autosaves: there is no Save button, so every keystroke is debounced
 * into one `notes:update`. Writes are last-write-wins by design — two people in
 * the same note will overwrite each other rather than merge.
 *
 * Images are fetched with the session token in an `Authorization` header and
 * held as object URLs. They are deliberately *not* addressed as
 * `/api/notes/images/<id>?token=<session-token>`: a `<img src>` URL lands in
 * the browser history, in every reverse proxy's access log, and — for an
 * instance published through a tunnel — in that provider's edge logs. A session
 * token is a bearer credential for the whole account, so it never goes in a URL.
 */

import ws from '$frontend/utils/ws';
import { authStore } from '$frontend/stores/features/auth.svelte';
import { registerDock } from '$frontend/stores/ui/project-workspace.svelte';
import { projectState } from '$frontend/stores/core/projects.svelte';
import { insertBefore, planMove, compareNotes, type NoteMove } from '$shared/utils/note-order';
import { noteHtmlToText } from '$shared/utils/note-content';
import { isClosed } from '$shared/utils/note-tasks';
import { areAllOf, retainIds, toggleId } from '$frontend/utils/project-list';
import { debug } from '$shared/utils/logger';
import type {
	NoteCollection,
	NoteColumn,
	NoteColumnColor,
	NoteImage,
	NotePriority,
	NoteScope,
	NoteStatus,
	NoteWithImages
} from '$shared/types/database/schema';

/** How long typing has to stop before the note is written back. */
const AUTOSAVE_DELAY_MS = 700;
/** Collapse a burst of remote edits into one refetch. */
const REMOTE_RELOAD_DELAY_MS = 400;

/** Closed tasks shown before "Show all": the recent ones are the ones looked for. */
export const DONE_SHOWN = 20;

export type NotesTab = 'notes' | 'tasks';
export type SaveStatus = 'idle' | 'pending' | 'saving' | 'saved' | 'error';

interface NotesState {
	tab: NotesTab;
	scope: NoteScope;
	collections: NoteCollection[];
	/** Collections of the scope not on screen — only as places to move a note to. */
	otherCollections: NoteCollection[];
	notes: NoteWithImages[];
	currentNoteId: string | null;
	/** Collection a new note lands in; null means the scope's default. */
	activeCollectionId: string | null;
	collapsed: Record<string, boolean>;
	search: string;
	/** The board's columns, in order. */
	columns: NoteColumn[];
	/** A collection being named: the notes that go in it, and whether the board then shows it. */
	newCollection: { noteIds: string[]; showOnBoard?: boolean } | null;
	/** The one collection the board shows; null shows all of them. */
	boardCollectionId: string | null;
	/** Columns of closed tasks opened past their first few. */
	expandedColumns: string[];
	/** Rows get checkboxes, and a click picks instead of opening. */
	selecting: boolean;
	selectedIds: string[];
	/** Notes waiting for the user to confirm deleting them. */
	pendingDeleteIds: string[];
	isLoading: boolean;
	saveStatus: SaveStatus;
	error: string | null;
}

export const notesState = $state<NotesState>({
	tab: 'notes',
	scope: 'project',
	collections: [],
	otherCollections: [],
	notes: [],
	currentNoteId: null,
	activeCollectionId: null,
	collapsed: {},
	search: '',
	columns: [],
	newCollection: null,
	boardCollectionId: null,
	expandedColumns: [],
	selecting: false,
	selectedIds: [],
	pendingDeleteIds: [],
	isLoading: false,
	saveStatus: 'idle',
	error: null
});

export const currentNote = {
	get value(): NoteWithImages | null {
		if (!notesState.currentNoteId) return null;
		return notesState.notes.find((n) => n.id === notesState.currentNoteId) ?? null;
	}
};

function currentProjectId(): string | null {
	return projectState.currentProject?.id ?? null;
}

// ============================================
// LOADING
// ============================================

export async function loadNotes(): Promise<void> {
	const scope = notesState.scope;
	const projectId = currentProjectId();
	if (scope === 'project' && !projectId) {
		notesState.collections = [];
		notesState.otherCollections = [];
		notesState.columns = [];
		notesState.notes = [];
		notesState.currentNoteId = null;
		exitSelection();
		return;
	}

	const load = ++loadGeneration;
	const writes = structureWrites;
	notesState.isLoading = true;
	notesState.error = null;
	try {
		const res = await ws.http('notes:list', { scope, projectId });
		// Another scope or project was opened meanwhile, and has its own load.
		if (load !== loadGeneration || scope !== notesState.scope || projectId !== currentProjectId()) return;
		if (writes !== structureWrites) {
			// Answered from before a move the user has already seen happen.
			scheduleReload();
			return;
		}
		notesState.collections = res.collections as NoteCollection[];
		notesState.otherCollections = res.otherCollections as NoteCollection[];
		notesState.columns = res.columns as NoteColumn[];
		notesState.notes = res.notes as NoteWithImages[];
		closeIfElsewhere();
		notesState.selectedIds = retainIds(notesState.selectedIds, notesState.notes.map((n) => n.id));
		notesState.pendingDeleteIds = retainIds(notesState.pendingDeleteIds, notesState.notes.map((n) => n.id));
		const known = (id: string | null) => (id && notesState.collections.some((c) => c.id === id) ? id : null);
		notesState.activeCollectionId = known(notesState.activeCollectionId);
		notesState.boardCollectionId = known(notesState.boardCollectionId);
	} catch (error) {
		if (load !== loadGeneration) return;
		notesState.error = error instanceof Error ? error.message : String(error);
		debug.error('notes', 'Failed to load notes:', error);
	} finally {
		if (load === loadGeneration) notesState.isLoading = false;
	}
}

let loadGeneration = 0;

/** Close the open note when it is gone, or now belongs to the other tab. */
function closeIfElsewhere(): void {
	if (!notesState.currentNoteId) return;
	const note = currentNote.value;
	if (!note || (note.status !== null) !== (notesState.tab === 'tasks')) notesState.currentNoteId = null;
}

/** The note that was open in the Notes tab, to return to from the board. */
let lastNoteId: string | null = null;

export function setTab(tab: NotesTab): void {
	if (notesState.tab === tab) return;
	void flushNoteSave();
	exitSelection();
	if (notesState.tab === 'notes') lastNoteId = notesState.currentNoteId;
	notesState.tab = tab;
	notesState.search = '';
	notesState.currentNoteId = tab === 'notes' ? lastNoteId : null;
	closeIfElsewhere();
}

/** Show one note, wherever it is: its scope, its tab, then the note itself. */
export async function openNote(id: string, scope: NoteScope): Promise<void> {
	if (scope !== notesState.scope) await setScope(scope);
	else await loadNotes();
	const note = notesState.notes.find((n) => n.id === id);
	if (!note) return;
	setTab(note.status === null ? 'notes' : 'tasks');
	exitSelection();
	selectNote(id);
}

/** Switch between this project's notes and the instance-wide ones. */
export async function setScope(scope: NoteScope): Promise<void> {
	if (notesState.scope === scope) return;
	// Anything still queued belongs to the collection we are leaving.
	await flushNoteSave();
	notesState.scope = scope;
	resetLists();
	await loadNotes();
}

function resetLists(): void {
	notesState.collections = [];
	notesState.otherCollections = [];
	notesState.columns = [];
	notesState.notes = [];
	notesState.currentNoteId = null;
	notesState.activeCollectionId = null;
	notesState.boardCollectionId = null;
	notesState.expandedColumns = [];
	notesState.newCollection = null;
	notesState.pendingDeleteIds = [];
	lastNoteId = null;
	exitSelection();
}

// ============================================
// WHAT IS ON SCREEN
// ============================================

/** Plain text per note, kept until the note's text changes. */
const plainTexts = new Map<string, { version: string; text: string }>();

export function plainText(note: NoteWithImages): string {
	const cached = plainTexts.get(note.id);
	if (cached?.version === note.updated_at) return cached.text;
	const text = noteHtmlToText(note.content);
	plainTexts.set(note.id, { version: note.updated_at, text });
	return text;
}

export function noteTitle(note: Pick<NoteWithImages, 'title'>): string {
	return note.title?.trim() || 'Untitled';
}

function matchesSearch(note: NoteWithImages): boolean {
	const query = notesState.search.trim().toLowerCase();
	return !query || noteTitle(note).toLowerCase().includes(query) || plainText(note).toLowerCase().includes(query);
}

/** Every plain note of a collection, in order, whatever the search says. */
export function notesOf(collectionId: string): NoteWithImages[] {
	return notesState.notes.filter((n) => n.status === null && n.collection_id === collectionId).sort(compareNotes);
}

/** Every task of a column, in order, whatever the search and filter say. */
export function tasksOf(columnId: string): NoteWithImages[] {
	return notesState.notes.filter((n) => n.column_id === columnId).sort(compareNotes);
}

export function shownNotes(collectionId: string): NoteWithImages[] {
	return notesOf(collectionId).filter(matchesSearch);
}

export function matchingTasks(columnId: string): NoteWithImages[] {
	const filter = notesState.boardCollectionId;
	return tasksOf(columnId).filter((n) => (!filter || n.collection_id === filter) && matchesSearch(n));
}

export function shownTasks(column: NoteColumn): NoteWithImages[] {
	const tasks = matchingTasks(column.id);
	return isClosed(column.kind) && !notesState.expandedColumns.includes(column.id) ? tasks.slice(0, DONE_SHOWN) : tasks;
}

/** Everything the user can see in the open tab, top to bottom. */
export function shownItems(): NoteWithImages[] {
	if (notesState.tab === 'tasks') return notesState.columns.flatMap(shownTasks);
	const searching = notesState.search.trim() !== '';
	return notesState.collections
		.filter((c) => searching || !notesState.collapsed[c.id])
		.flatMap((c) => shownNotes(c.id));
}

// ============================================
// SELECTION
// ============================================

/** Where a Shift-click range starts. */
let selectionAnchor: string | null = null;

export function startSelection(id?: string): void {
	notesState.selecting = true;
	if (id && !notesState.selectedIds.includes(id)) toggleSelected(id);
}

export function exitSelection(): void {
	notesState.selecting = false;
	notesState.selectedIds = [];
	selectionAnchor = null;
}

export function toggleSelected(id: string): void {
	notesState.selecting = true;
	notesState.selectedIds = toggleId(notesState.selectedIds, id);
	selectionAnchor = id;
}

/** Pick everything from the last picked row to this one. */
function selectThrough(id: string): void {
	const ids = shownItems().map((n) => n.id);
	const from = selectionAnchor ? ids.indexOf(selectionAnchor) : -1;
	const to = ids.indexOf(id);
	if (from === -1 || to === -1) return toggleSelected(id);
	const range = ids.slice(Math.min(from, to), Math.max(from, to) + 1);
	notesState.selectedIds = [...new Set([...notesState.selectedIds, ...range])];
}

/** The picked notes still on screen, in the order they are shown. */
export function selectedNotes(): NoteWithImages[] {
	return shownItems().filter((n) => notesState.selectedIds.includes(n.id));
}

export function allSelected(): boolean {
	return areAllOf(notesState.selectedIds, shownItems().map((n) => n.id));
}

export function toggleSelectAll(): void {
	notesState.selectedIds = allSelected() ? [] : shownItems().map((n) => n.id);
}

/** A click on a row: opens it, or picks it — while selecting, or with Ctrl/⌘ held. */
export function activateRow(event: MouseEvent, id: string): void {
	if (event.shiftKey && notesState.selecting) selectThrough(id);
	else if (notesState.selecting || event.metaKey || event.ctrlKey) toggleSelected(id);
	else selectNote(id);
}

// ============================================
// COLLECTIONS
// ============================================

export async function createCollection(name: string): Promise<NoteCollection | null> {
	const res = await ws.http('notes:create-collection', {
		name,
		scope: notesState.scope,
		projectId: notesState.scope === 'project' ? currentProjectId() : null
	});
	const collection = res.collection as NoteCollection;
	notesState.collections = [...notesState.collections.filter((c) => c.id !== collection.id), collection];
	notesState.activeCollectionId = collection.id;
	return collection;
}

export async function renameCollection(id: string, name: string): Promise<void> {
	const res = await ws.http('notes:rename-collection', { id, name });
	const collection = res.collection as NoteCollection | null;
	if (!collection) return;
	notesState.collections = notesState.collections.map((c) => (c.id === id ? collection : c));
}

/** Put a collection in front of another; null for the end. */
export async function moveCollection(id: string, beforeId: string | null): Promise<void> {
	const byId = new Map(notesState.collections.map((c) => [c.id, c]));
	const order = insertBefore([...byId.keys()], [id], beforeId);
	await writeStructure(
		() => (notesState.collections = order.map((key, position) => ({ ...byId.get(key)!, position }))),
		() => ws.http('notes:move-collection', { id, beforeId })
	);
}

export async function deleteCollection(id: string): Promise<void> {
	const doomed = notesState.notes.filter((n) => n.collection_id === id);
	await ws.http('notes:delete-collection', { id });
	for (const note of doomed) {
		for (const image of note.images) releaseNoteImageUrl(image.id);
	}
	notesState.collections = notesState.collections.filter((c) => c.id !== id);
	notesState.notes = notesState.notes.filter((n) => n.collection_id !== id);
	if (notesState.activeCollectionId === id) notesState.activeCollectionId = null;
	if (notesState.boardCollectionId === id) notesState.boardCollectionId = null;
	if (doomed.some((n) => n.id === notesState.currentNoteId)) notesState.currentNoteId = null;
}

// ============================================
// BOARD COLUMNS
// ============================================

type ColumnValues = { name: string; kind: NoteStatus; color: NoteColumnColor; sentTo: string | null; nextTo: string | null };

export async function createColumn(values: ColumnValues): Promise<string> {
	const res = await ws.http('notes:create-column', {
		scope: notesState.scope,
		projectId: notesState.scope === 'project' ? currentProjectId() : null,
		...values
	});
	const column = res.column as NoteColumn;
	notesState.columns = [...notesState.columns.filter((c) => c.id !== column.id), column];
	return column.id;
}

export async function updateColumn(id: string, values: ColumnValues): Promise<void> {
	await writeStructure(
		() => {
			notesState.columns = notesState.columns.map((c) => (c.id === id ? { ...c, name: values.name, kind: values.kind, color: values.color, sent_to: values.sentTo, next_to: values.nextTo } : c));
			notesState.notes = notesState.notes.map((n) => (n.column_id === id ? { ...n, status: values.kind } : n));
		},
		() => ws.http('notes:update-column', { id, ...values })
	);
}

/** Put a column in front of another; null for the end. */
export async function moveColumn(id: string, beforeId: string | null): Promise<void> {
	const byId = new Map(notesState.columns.map((c) => [c.id, c]));
	const order = insertBefore([...byId.keys()], [id], beforeId);
	await writeStructure(
		() => (notesState.columns = order.map((key, position) => ({ ...byId.get(key)!, position }))),
		() => ws.http('notes:move-column', { id, beforeId })
	);
}

/** Delete a column, handing its tasks to `moveTo`. */
export async function deleteColumn(id: string, moveTo: string | null): Promise<void> {
	await ws.http('notes:delete-column', { id, moveTo });
	await loadNotes();
}

export function toggleCollection(id: string): void {
	notesState.collapsed[id] = !notesState.collapsed[id];
}

// ============================================
// NOTES
// ============================================

export async function createNote(collectionId?: string | null): Promise<NoteWithImages | null> {
	await flushNoteSave();
	const target = collectionId ?? notesState.activeCollectionId;
	const res = await ws.http('notes:create', {
		...(target ? { collectionId: target } : {}),
		scope: notesState.scope,
		projectId: notesState.scope === 'project' ? currentProjectId() : null,
		title: 'Untitled',
		content: ''
	});
	const note = res.note as NoteWithImages;
	await showCreated(note);
	exitSelection();
	notesState.collapsed[note.collection_id] = false;
	notesState.currentNoteId = note.id;
	notesState.activeCollectionId = note.collection_id;
	return note;
}

/** Put a note the server just made on screen. */
async function showCreated(note: NoteWithImages): Promise<void> {
	// The default collection may have been created by the same call.
	if (!notesState.collections.some((c) => c.id === note.collection_id)) await loadNotes();
	else if (!notesState.notes.some((n) => n.id === note.id)) notesState.notes = [note, ...notesState.notes];
}

/** Add a task from its title alone; the board stays open for the next one. */
export async function createTask(title: string, columnId: string): Promise<void> {
	const res = await ws.http('notes:create', {
		...(notesState.boardCollectionId ? { collectionId: notesState.boardCollectionId } : {}),
		scope: notesState.scope,
		projectId: notesState.scope === 'project' ? currentProjectId() : null,
		title,
		columnId
	});
	await showCreated(res.note as NoteWithImages);
}

async function updateNote(id: string, patch: { title?: string | null; content?: string }): Promise<void> {
	const res = await ws.http('notes:update', { id, ...patch });
	const note = res.note as NoteWithImages | null;
	if (!note) return;
	// Only the text: the answer may be older than a move made while it was on its way.
	const { title, content, updated_at, images } = note;
	notesState.notes = notesState.notes.map((n) => (n.id === id ? { ...n, title, content, updated_at, images } : n));
}

/** Moves and details being written, and how many there have been. */
let structureInFlight = 0;
let structureWrites = 0;

/** Show a change now and write it; put the server's version back if it refuses. */
async function writeStructure(apply: () => void, request: () => Promise<unknown>): Promise<void> {
	structureInFlight++;
	structureWrites++;
	apply();
	let failed = true;
	try {
		await request();
		failed = false;
	} finally {
		structureInFlight--;
		if (failed) void loadNotes();
	}
}

/** Move notes to another collection, column or place — see `NoteMove`. */
export async function moveNotes(move: NoteMove): Promise<void> {
	if (move.ids.length === 0) return;
	await writeStructure(() => {
		const here = new Set(notesState.collections.map((c) => c.id));
		// What leaves this scope leaves the list, so only this board's columns matter.
		const plan = planMove(notesState.notes, move, {
			scopeOf: (id) => (here.has(id) ? 'here' : 'elsewhere'),
			columnsOf: (scope) => (scope === 'here' ? notesState.columns : [])
		});
		const now = new Date().toISOString();
		notesState.notes = notesState.notes
			.map((note) => {
				const place = plan.get(note.id);
				if (!place) return note;
				return { ...note, ...place, completed_at: place.status === 'done' ? (note.completed_at ?? now) : null };
			})
			.filter((note) => here.has(note.collection_id));
		closeIfElsewhere();
	}, () => ws.http('notes:move', { ...move }));
}

export async function setNoteDetails(
	ids: string[],
	patch: { pinned?: boolean; priority?: NotePriority; dueDate?: string | null }
): Promise<void> {
	await writeStructure(() => {
		notesState.notes = notesState.notes.map((note) =>
			ids.includes(note.id)
				? {
						...note,
						...(patch.pinned !== undefined && { pinned: patch.pinned ? 1 : 0 }),
						...(patch.priority !== undefined && { priority: patch.priority }),
						...(patch.dueDate !== undefined && { due_date: patch.dueDate })
					}
				: note
		);
	}, () => ws.http('notes:set-details', { ids, ...patch }));
}

export async function duplicateNote(id: string): Promise<void> {
	await flushNoteSave();
	await ws.http('notes:duplicate', { id });
	await loadNotes();
}

/** Ask before deleting; the dialog shows while there is something to ask about. */
export function requestDeleteNotes(ids: string[]): void {
	notesState.pendingDeleteIds = ids;
}

export async function deleteNotes(ids: string[]): Promise<void> {
	// Drop any queued write first, or it would be sent for a note that is gone.
	if (queued && ids.includes(queued.id)) queued = null;
	const doomed = notesState.notes.filter((n) => ids.includes(n.id));
	await writeStructure(
		() => {
			notesState.notes = notesState.notes.filter((n) => !ids.includes(n.id));
			notesState.selectedIds = notesState.selectedIds.filter((id) => !ids.includes(id));
			closeIfElsewhere();
		},
		() => ws.http('notes:delete', { ids })
	);
	for (const note of doomed) {
		plainTexts.delete(note.id);
		for (const image of note.images) releaseNoteImageUrl(image.id);
	}
}

export function selectNote(id: string | null): void {
	if (id === notesState.currentNoteId) return;
	// The queued write belongs to the note being left, so it has to land before
	// the editor swaps its contents out from under it.
	void flushNoteSave();
	notesState.currentNoteId = id;
	if (id) {
		const note = notesState.notes.find((n) => n.id === id);
		if (note) notesState.activeCollectionId = note.collection_id;
	}
}

export function clearNotes(): void {
	queued = null;
	if (saveTimer) {
		clearTimeout(saveTimer);
		saveTimer = null;
	}
	// A load still on its way belongs to the project being left.
	loadGeneration++;
	resetLists();
	plainTexts.clear();
	notesState.search = '';
	notesState.isLoading = false;
	notesState.saveStatus = 'idle';
	notesState.error = null;
	releaseAllNoteImageUrls();
}

// ============================================
// AUTOSAVE
// ============================================

let saveTimer: ReturnType<typeof setTimeout> | null = null;
let queued: { id: string; title: string | null; content: string } | null = null;
let inFlight = 0;

/** Whether this client is mid-save. */
function hasOwnWritePending(): boolean {
	return queued !== null || inFlight > 0;
}

/** Debounce an edit into a single write. Replaces any pending edit for the note. */
export function queueNoteSave(id: string, patch: { title: string | null; content: string }): void {
	// A queued edit for a *different* note must land before this one replaces it,
	// otherwise switching notes mid-debounce silently drops the earlier edit.
	if (queued && queued.id !== id) void flushNoteSave();
	queued = { id, ...patch };
	notesState.saveStatus = 'pending';
	if (saveTimer) clearTimeout(saveTimer);
	saveTimer = setTimeout(() => void flushNoteSave(), AUTOSAVE_DELAY_MS);
}

/** Write the queued edit now. Safe to call when nothing is queued. */
export async function flushNoteSave(): Promise<void> {
	if (saveTimer) {
		clearTimeout(saveTimer);
		saveTimer = null;
	}
	const pending = queued;
	if (!pending) return;
	queued = null;
	inFlight++;
	notesState.saveStatus = 'saving';
	let failed = false;
	try {
		await updateNote(pending.id, { title: pending.title, content: pending.content });
	} catch (error) {
		debug.error('notes', 'Autosave failed:', error);
		failed = true;
	} finally {
		inFlight--;
	}
	// Settled *after* the counter drops: asking `hasOwnWritePending()` while this
	// write is still counted would never report anything but "saving".
	if (failed) notesState.saveStatus = 'error';
	else if (!hasOwnWritePending()) notesState.saveStatus = 'saved';
}

// ============================================
// IMAGES
// ============================================

/**
 * Object URLs keyed by image id. Attachments are immutable — a new id is minted
 * per upload — so one fetch per image per session is enough, and the editor can
 * re-render the same note without re-downloading it.
 */
const imageUrls = new Map<string, string>();
const imageRequests = new Map<string, Promise<string | null>>();

function authToken(): string {
	return authStore.sessionToken ?? '';
}

/** Fetch an attachment and return a displayable object URL (null on failure). */
export async function resolveNoteImageUrl(imageId: string): Promise<string | null> {
	const cached = imageUrls.get(imageId);
	if (cached) return cached;
	const inflight = imageRequests.get(imageId);
	if (inflight) return inflight;

	const request = (async () => {
		try {
			const res = await fetch(`/api/notes/images/${encodeURIComponent(imageId)}`, {
				headers: { Authorization: `Bearer ${authToken()}` }
			});
			if (!res.ok) {
				debug.error('notes', `Failed to load image ${imageId}: ${res.status}`);
				return null;
			}
			const url = URL.createObjectURL(await res.blob());
			imageUrls.set(imageId, url);
			return url;
		} catch (error) {
			debug.error('notes', 'Failed to load image:', error);
			return null;
		} finally {
			imageRequests.delete(imageId);
		}
	})();
	imageRequests.set(imageId, request);
	return request;
}

function releaseNoteImageUrl(imageId: string): void {
	const url = imageUrls.get(imageId);
	if (!url) return;
	URL.revokeObjectURL(url);
	imageUrls.delete(imageId);
}

function releaseAllNoteImageUrls(): void {
	for (const url of imageUrls.values()) URL.revokeObjectURL(url);
	imageUrls.clear();
	imageRequests.clear();
}

export async function uploadNoteImage(
	noteId: string,
	file: File
): Promise<{ image: NoteImage; url: string }> {
	const url = new URL('/api/notes/images/upload', window.location.origin);
	url.searchParams.set('noteId', noteId);
	url.searchParams.set('fileName', file.name);
	url.searchParams.set('fileSize', String(file.size));

	const res = await fetch(url.toString(), {
		method: 'POST',
		headers: { Authorization: `Bearer ${authToken()}` },
		body: file
	});
	if (!res.ok) {
		const text = await res.text().catch(() => res.statusText);
		throw new Error(text || `Upload failed: ${res.status}`);
	}
	const data = (await res.json()) as { image: NoteImage; url: string };
	notesState.notes = notesState.notes.map((n) =>
		n.id === noteId ? { ...n, images: [...n.images, data.image] } : n
	);
	return data;
}

export async function deleteNoteImage(imageId: string, noteId: string): Promise<void> {
	await ws.http('notes:delete-image', { imageId });
	releaseNoteImageUrl(imageId);
	notesState.notes = notesState.notes.map((n) =>
		n.id === noteId ? { ...n, images: n.images.filter((img) => img.id !== imageId) } : n
	);
}

// ============================================
// WORKSPACE WIRING
// ============================================

let eventsBound = false;
let reloadTimer: ReturnType<typeof setTimeout> | null = null;

function scheduleReload(): void {
	if (reloadTimer) clearTimeout(reloadTimer);
	reloadTimer = setTimeout(() => {
		reloadTimer = null;
		void loadNotes();
	}, REMOTE_RELOAD_DELAY_MS);
}

/** Subscribe to note events from every device. Idempotent. */
export function initNotesEvents(): void {
	if (eventsBound) return;
	eventsBound = true;

	ws.on('notes:changed', (payload) => {
		if (payload.scope !== notesState.scope) return;
		if (payload.scope === 'project' && payload.projectId !== currentProjectId()) return;
		// Our own autosave echoes back here every debounce window; the response to
		// that write already updated the list, so refetching would be pure churn.
		if (hasOwnWritePending() || structureInFlight > 0) return;
		scheduleReload();
	});

	// Best-effort catch for a tab closed mid-debounce. The socket write may not
	// leave before the page goes, so the debounce is kept short rather than this
	// being relied on; closing the panel or leaving the field flushes properly.
	window.addEventListener('beforeunload', () => {
		void flushNoteSave();
	});
}

// Notes has no dock panel — it is reached from More Tools — but it still needs
// the switch lifecycle: `clear()` drops the previous project's notes before the
// new project is revealed, and `load()` runs after. Without `panelId` there is
// no panel to show a skeleton, so `notesState.isLoading` carries the modal's
// own loading state instead.
registerDock({
	id: 'notes',
	clear() {
		clearNotes();
	},
	load() {
		initNotesEvents();
		return loadNotes();
	}
});
