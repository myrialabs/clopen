/**
 * Snapshot Restore Handler
 *
 * Two steps, and a way back:
 * 1. Preview: the files that changed since the restore point without this
 *    chat's AI doing it, for the restore dialog to ask about
 * 2. Restore: undo the AI's changes, and the listed files the user ticked
 * 3. Undo: take the last restore back, until the chat's next turn
 *
 * The logic lives in `backend/snapshot/restore.ts` so a chat channel can go
 * back to a checkpoint exactly as the web UI does; these routes only check
 * access and delegate.
 */

import { t } from 'elysia';
import path from 'path';
import fs from 'fs/promises';
import { createRouter } from '$shared/utils/ws-server';
import { debug } from '$shared/utils/logger';
import { previewSessionRestore, restoreSessionTo, undoSessionRestore } from '../../snapshot/restore';
import { blobStore } from '../../snapshot/blob-store';
import { isBinaryBuffer } from '../../snapshot/turn-changes';
import { resolveSessionRoot } from '../../worktrees';
import { requireSessionAccess } from '../access';

const RestoreGroupSchema = t.Union([
	t.Literal('deleted'),
	t.Literal('edited'),
	t.Literal('added'),
	t.Literal('other-chat')
]);

const GroupCount = t.Object({ total: t.Number(), checked: t.Number() });

/** Above this, a side of the comparison is not sent: the dialog says so instead. */
const MAX_COMPARE_BYTES = 1024 * 1024;

export const restoreHandler = createRouter()
	.http('snapshot:preview-restore', {
		data: t.Object({
			messageId: t.String(),
			sessionId: t.String()
		}),
		response: t.Object({
			items: t.Array(t.Object({
				path: t.String(),
				change: t.Union([t.Literal('added'), t.Literal('edited'), t.Literal('deleted')]),
				group: RestoreGroupSchema,
				inGit: t.Boolean(),
				checked: t.Boolean(),
				targetHash: t.String()
			})),
			counts: t.Object({
				deleted: GroupCount,
				edited: GroupCount,
				added: GroupCount,
				'other-chat': GroupCount
			}),
			tooMany: t.Boolean()
		})
	}, async ({ data }) => {
		requireSessionAccess(data.sessionId);
		const preview = await previewSessionRestore(data.sessionId, data.messageId);
		debug.log('snapshot', `Restore preview: ${preview.tooMany ? 'too many to list' : `${preview.items.length} file(s) to ask about`}`);
		return preview;
	})

	.http('snapshot:restore', {
		data: t.Object({
			messageId: t.String(),
			sessionId: t.String(),
			choice: t.Optional(t.Object({
				paths: t.Optional(t.Array(t.String())),
				groups: t.Optional(t.Partial(t.Object({
					deleted: t.Boolean(),
					edited: t.Boolean(),
					added: t.Boolean(),
					'other-chat': t.Boolean()
				})))
			}))
		}),
		response: t.Object({
			restoredTo: t.Object({
				messageId: t.String(),
				timestamp: t.String()
			}),
			filesRestored: t.Number(),
			filesSkipped: t.Number(),
			broughtBack: t.Number(),
			removed: t.Number(),
			reverted: t.Number(),
			canUndo: t.Boolean()
		})
	}, async ({ data }) => {
		requireSessionAccess(data.sessionId);
		return restoreSessionTo(data.sessionId, data.messageId, data.choice);
	})

	.http('snapshot:undo-restore', {
		data: t.Object({ sessionId: t.String() }),
		response: t.Object({ filesRestored: t.Number() })
	}, async ({ data }) => {
		requireSessionAccess(data.sessionId);
		return undoSessionRestore(data.sessionId);
	})

	/**
	 * One listed file, then and now, for the dialog's comparison. Read on
	 * demand: a script can change hundreds of files, and the dialog must open
	 * without reading them all.
	 */
	.http('snapshot:read-restore-file', {
		data: t.Object({
			sessionId: t.String(),
			path: t.String(),
			targetHash: t.String()
		}),
		response: t.Object({
			before: t.Union([t.String(), t.Null()]),
			after: t.Union([t.String(), t.Null()]),
			binary: t.Boolean(),
			tooLarge: t.Boolean()
		})
	}, async ({ data }) => {
		requireSessionAccess(data.sessionId);
		const root = resolveSessionRoot(data.sessionId)?.path;
		if (!root) throw new Error('Project folder not found');
		const fullPath = path.resolve(root, data.path);
		if (fullPath !== root && !fullPath.startsWith(root + path.sep)) throw new Error('Path is outside the project');
		if (data.targetHash && !/^[0-9a-f]{64}$/.test(data.targetHash)) throw new Error('Invalid content id');

		const read = async (load: () => Promise<Buffer>): Promise<Buffer | null> => {
			try {
				return await load();
			} catch {
				return null;
			}
		};
		const before = data.targetHash ? await read(() => blobStore.readBlob(data.targetHash)) : null;
		const after = await read(() => fs.readFile(fullPath));
		const binary = [before, after].some((buffer) => buffer && isBinaryBuffer(buffer));
		const tooLarge = [before, after].some((buffer) => buffer && buffer.length > MAX_COMPARE_BYTES);
		const text = (buffer: Buffer | null) => (buffer && !binary && !tooLarge ? buffer.toString('utf8') : null);
		return { before: text(before), after: text(after), binary, tooLarge };
	});
