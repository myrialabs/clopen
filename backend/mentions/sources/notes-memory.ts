/**
 * Notes (this project's and the global ones) and memories from the memory
 * graph.
 *
 * A note or a task is attached as its markdown, with its images beside it. A memory is attached with the memories
 * it is connected to, because the one that answers the question is often
 * next to the one that was found.
 */

import { readFile } from 'node:fs/promises';

import type { CapturedAttachment, MentionCandidate } from '$shared/types/mentions';
import type { NoteWithImages } from '$shared/types/database/schema';
import type { GraphNode } from '$shared/types/memory';
import { buildContextDocument } from '$shared/utils/context-document';
import { noteHtmlToMarkdown, noteImageIds } from '$shared/utils/note-content';
import { COLUMN_KINDS, PRIORITY_LABELS } from '$shared/utils/note-tasks';
import { noteCollectionQueries, noteColumnQueries, noteQueries } from '$backend/database/queries/note-queries';
import { canAccessCollection } from '$backend/notes/access';
import { noteTitle } from '$backend/notes/search';
import { resolveNoteImagePath } from '$backend/notes/storage';
import { retrieve } from '$backend/memory/retrieval';
import { buildNodeDetail } from '$backend/memory/view';
import { graphQueries } from '$backend/database/queries';
import { ago, rank, wants } from '../shared';
import { refString, type MentionContext, type MentionSource } from '../types';

const NOTES = 'notes';
const MEMORY = 'memory';

function notesOf(ctx: MentionContext) {
	const collections = [
		...noteCollectionQueries.listByScope('project', ctx.projectId),
		...noteCollectionQueries.listByScope('global', null)
	].filter(canAccessCollection);
	const names = new Map(collections.map((collection) => [collection.id, collection]));
	return noteQueries
		.listByCollections(collections.map((collection) => collection.id))
		.sort((a, b) => b.updated_at.localeCompare(a.updated_at))
		.map((note) => ({ note, collection: names.get(note.collection_id)! }));
}

/** A task's column by its own name; what the column means follows, since a name alone may not say. */
function taskStatus(note: Pick<NoteWithImages, 'status' | 'column_id'>): string | null {
	if (!note.status) return null;
	const kind = COLUMN_KINDS.find((entry) => entry.id === note.status)!.label.toLowerCase();
	const column = note.column_id ? noteColumnQueries.getById(note.column_id) : null;
	return column ? `${column.name} (${kind})` : kind;
}

/** The note's pictures in the order the text shows them; one that cannot be read is left out. */
async function noteImages(note: NoteWithImages): Promise<CapturedAttachment[]> {
	const shown = noteImageIds(note.content);
	const images = await Promise.all(
		shown.map(async (id): Promise<CapturedAttachment | null> => {
			const image = note.images.find((entry) => entry.id === id);
			const path = image ? resolveNoteImagePath(image.storage_path) : null;
			const bytes = path ? await readFile(path).catch(() => null) : null;
			return image && bytes ? { fileName: image.file_name, mediaType: image.mime_type, data: bytes.toString('base64') } : null;
		})
	);
	return images.filter((image) => image !== null);
}

function memoryRow(node: GraphNode): MentionCandidate {
	return {
		key: `memory:${node.id}`, kind: 'memory', group: 'Memory', label: node.label,
		detail: `${node.subkind} · ${ago(node.updatedAt)}`, icon: 'lucide:brain', ref: { nodeId: node.id }
	};
}

/** Below this a memory search matches everything and nothing in particular. */
const MIN_MEMORY_QUERY = 3;

/** Opened with nothing typed: the user's standing instructions, then what was learned lately. */
function recentMemories(ctx: MentionContext, limit: number): MentionCandidate[] {
	const seen = new Set<string>();
	const nodes = [...graphQueries.standingInstructions(ctx.projectId, limit), ...graphQueries.timeline({ projectId: ctx.projectId, limit })];
	return nodes.filter((node) => !seen.has(node.id) && seen.add(node.id)).slice(0, limit).map(memoryRow);
}

function memories(ctx: MentionContext, query: string, limit: number): MentionCandidate[] {
	if (query.trim().length < MIN_MEMORY_QUERY) return [];
	const result = retrieve({ query, projectIds: [ctx.projectId], limit, expandHops: 0, precise: true });
	return result.hits.map((hit) => memoryRow(hit.node));
}

export const notesMemorySource: MentionSource = {
	kinds: ['note', 'memory'],

	categories: () => [
		{ id: NOTES, label: 'Notes & tasks', detail: 'This project’s and the global ones', icon: 'lucide:notebook-pen', group: 'Knowledge' },
		{ id: MEMORY, label: 'Memory', detail: 'Search what past sessions learned', icon: 'lucide:brain', group: 'Knowledge' }
	],

	async list(ctx, request) {
		const noteRows = () =>
			notesOf(ctx).map(({ note, collection }): MentionCandidate => ({
				key: `note:${note.id}`, kind: 'note', group: 'Notes & tasks', label: noteTitle(note),
				detail: `${note.status ? 'Task' : 'Note'} · ${collection.name}${collection.scope === 'global' ? ' (global)' : ''} · ${ago(note.updated_at)}`,
				icon: note.status ? 'lucide:square-check' : 'lucide:notebook-pen', ref: { noteId: note.id }
			}));

		if (wants(request.category, NOTES) === 'own') return rank(noteRows(), request.query, (row) => [row.label, row.detail], request.limit);
		if (wants(request.category, MEMORY) === 'own') {
			return request.query.trim() ? memories(ctx, request.query, request.limit) : recentMemories(ctx, request.limit);
		}
		if (request.category || !request.query.trim()) return [];
		return [...rank(noteRows(), request.query, (row) => [row.label], 2), ...memories(ctx, request.query, 2)];
	},

	async capture(_ctx, kind, ref) {
		if (kind === 'note') {
			const noteId = refString(ref, 'noteId');
			const collection = noteCollectionQueries.getForNote(noteId);
			if (!collection || !canAccessCollection(collection)) throw new Error('That note is gone');
			const note = noteQueries.getById(noteId);
			if (!note) throw new Error('That note is gone');
			const names = new Map(note.images.map((image) => [image.id, image.file_name]));
			const body = noteHtmlToMarkdown(note.content, (id) => (id && names.has(id) ? `[image: ${names.get(id)}]` : ''));
			return {
				documents: [buildContextDocument({
					kind, label: noteTitle(note), detail: collection.name, noteId: note.id, task: note.status !== null,
					facts: [['Collection', `${collection.name} (${collection.scope})`],
						['Task status', taskStatus(note)],
						['Priority', note.priority ? PRIORITY_LABELS[note.priority] : null], ['Due', note.due_date],
						['Updated', note.updated_at],
						['Images', note.images.length ? note.images.map((image) => image.file_name).join(', ') : null]],
					sections: [{ title: note.status ? 'Task' : 'Note', body: body || 'No text beyond the title.' }]
				})],
				images: await noteImages(note)
			};
		}

		const detail = buildNodeDetail(refString(ref, 'nodeId'), 1);
		if (!detail?.node) throw new Error('That memory is gone');
		const { node, neighbours } = detail;
		const related = neighbours
			.filter((entry) => entry.node.id !== node.id)
			.slice(0, 12)
			.map((entry) => `### ${entry.node.label} (${entry.node.subkind})\n\n${entry.node.body}`)
			.join('\n\n');
		return {
			documents: [buildContextDocument({
				kind, label: node.label, detail: node.subkind,
				facts: [['Kind', node.subkind], ['Scope', node.scope], ['Confidence', node.confidence.toFixed(2)],
					['Paths', node.relatedPaths?.length ? node.relatedPaths.join(', ') : null]],
				sections: [{ title: 'Memory', body: node.body }, ...(related ? [{ title: 'Connected memories', body: related }] : [])]
			})]
		};
	}
};
