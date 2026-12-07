/**
 * Files and folders handed to the message box — dropped, pasted or picked.
 *
 * A dropped folder shows up in `DataTransfer.files` as one empty entry with no
 * type; what is in it can only be read through the entry API, and only while
 * the event is being handled. So the entries are taken during the event
 * (`takeTransfer`) and walked afterwards (`readTransfer`).
 */

export interface PickedFolder {
	name: string;
	/** Every file in it, with its path inside the folder (`/`-separated). */
	files: Array<{ path: string; file: File }>;
	/** Files left out (OS clutter, `.git`, `node_modules`). */
	skipped: number;
}

export type Picked = File | PickedFolder;

export function isPickedFolder(picked: Picked): picked is PickedFolder {
	return !(picked instanceof File);
}

/** Never worth sending to a model, and `.git` / `node_modules` can be huge. */
const SKIPPED_NAMES = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini', '.git', 'node_modules']);

interface TakenItem {
	file: File | null;
	entry: FileSystemEntry | null;
}

function entryOf(item: DataTransferItem): FileSystemEntry | null {
	const withEntry = item as DataTransferItem & {
		getAsEntry?: () => FileSystemEntry | null;
		webkitGetAsEntry?: () => FileSystemEntry | null;
	};
	try {
		return withEntry.getAsEntry?.() ?? withEntry.webkitGetAsEntry?.() ?? null;
	} catch {
		return null;
	}
}

/** What a drop or paste carries. Call while the event is being handled. */
export function takeTransfer(transfer: DataTransfer | null | undefined): TakenItem[] {
	if (!transfer) return [];
	const items = Array.from(transfer.items ?? []).filter((item) => item.kind === 'file');
	if (items.length === 0) return Array.from(transfer.files ?? []).map((file) => ({ file, entry: null }));
	return items.map((item) => ({ file: item.getAsFile(), entry: entryOf(item) }));
}

function readEntries(reader: FileSystemDirectoryReader): Promise<FileSystemEntry[]> {
	return new Promise((resolve, reject) => {
		const all: FileSystemEntry[] = [];
		// readEntries hands them over in batches until it returns none.
		const next = () =>
			reader.readEntries((batch) => {
				if (batch.length === 0) resolve(all);
				else {
					all.push(...batch);
					next();
				}
			}, reject);
		next();
	});
}

function fileOf(entry: FileSystemFileEntry): Promise<File> {
	return new Promise((resolve, reject) => entry.file(resolve, reject));
}

async function walk(entry: FileSystemEntry, prefix: string, folder: PickedFolder): Promise<void> {
	if (SKIPPED_NAMES.has(entry.name)) {
		folder.skipped++;
		return;
	}
	const path = prefix ? `${prefix}/${entry.name}` : entry.name;
	if (entry.isFile) {
		folder.files.push({ path, file: await fileOf(entry as FileSystemFileEntry) });
		return;
	}
	if (entry.isDirectory) {
		for (const child of await readEntries((entry as FileSystemDirectoryEntry).createReader())) {
			await walk(child, path, folder);
		}
	}
}

/** The files and folders taken from a drop or paste, folders read in full. */
export async function readTransfer(taken: TakenItem[]): Promise<Picked[]> {
	const picked: Picked[] = [];
	for (const { file, entry } of taken) {
		if (entry?.isDirectory) {
			const folder: PickedFolder = { name: entry.name, files: [], skipped: 0 };
			for (const child of await readEntries((entry as FileSystemDirectoryEntry).createReader())) {
				await walk(child, '', folder);
			}
			picked.push(folder);
		} else if (file) {
			picked.push(file);
		}
	}
	return picked;
}

/** Files chosen with a folder picker (`webkitdirectory`), grouped back into their folders. */
export function foldersFromPicker(files: File[]): PickedFolder[] {
	const folders = new Map<string, PickedFolder>();
	for (const file of files) {
		const parts = (file.webkitRelativePath || file.name).split('/');
		const name = parts.length > 1 ? parts[0] : 'folder';
		const folder = folders.get(name) ?? { name, files: [], skipped: 0 };
		const inside = parts.slice(1);
		if (inside.some((part) => SKIPPED_NAMES.has(part))) folder.skipped++;
		else folder.files.push({ path: inside.join('/') || file.name, file });
		folders.set(name, folder);
	}
	return [...folders.values()];
}
