/**
 * Copying a note together with its images.
 *
 * The copy gets files of its own. Pointing it at the original's would take the
 * pictures out of the copy the day the original is deleted.
 */

import { copyFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';

import type { Note } from '$shared/types/database/schema';
import { debug } from '$shared/utils/logger';
import { noteImageQueries, noteQueries } from '../database/queries/note-queries';
import { getNoteDir, noteImageRelPath, resolveNoteImagePath, sanitizeImageFileName } from './storage';

export async function duplicateNote(source: Note, createdBy: string | null): Promise<Note> {
	const copy = noteQueries.duplicate(source, createdBy);
	let content = copy.content;
	for (const image of noteImageQueries.listByNote(source.id)) {
		const from = resolveNoteImagePath(image.storage_path);
		if (!from) continue;
		const storedName = `${crypto.randomUUID()}-${sanitizeImageFileName(image.file_name)}`;
		try {
			await mkdir(getNoteDir(copy.collection_id, copy.id), { recursive: true });
			await copyFile(from, join(getNoteDir(copy.collection_id, copy.id), storedName));
		} catch (error) {
			// One unreadable picture must not cost the user the text.
			debug.warn('notes', `Could not copy image ${image.id}:`, error);
			continue;
		}
		const record = noteImageQueries.create({
			noteId: copy.id,
			fileName: image.file_name,
			mimeType: image.mime_type,
			size: image.size,
			storagePath: noteImageRelPath(copy.collection_id, copy.id, storedName)
		});
		content = content.replaceAll(image.id, record.id);
	}
	return content === copy.content ? copy : (noteQueries.update(copy.id, { content }) ?? copy);
}
