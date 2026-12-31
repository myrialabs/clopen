/**
 * Snapshot Restore Handler
 *
 * Two steps, and a way back:
 * 1. Preview: what the AI changed since the restore point, and which of it
 *    goes back, for the restore dialog
 * 2. Restore: undo the listed files the user ticked, and move the chat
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
import { pendingSessionUndo, previewSessionRestore, restoreSessionTo, undoSessionRestore } from '../../snapshot/restore';
import { blobStore } from '../../snapshot/blob-store';
import { isBinaryBuffer } from '../../snapshot/turn-changes';
import { resolveSessionRoot } from '../../worktrees';
import { requireSessionAccess } from '../access';

const RestoreStateSchema = t.Union([
	t.Literal('ready'),
	t.Literal('committed'),
	t.Literal('changed'),
	t.Literal('unsure'),
	t.Literal('unavailable')
]);

/** Above this, a side of the comparison is not sent: the dialog says so instead. */
const MAX_COMPARE_BYTES = 1024 * 1024;

export const restoreHandler = createRouter()
	.http('snapshot:preview-restore', {
		data: t.Object({
			messageId: t.String(),
			sessionId: t.String(),
			/** Also list the files deleted outside the chat since. */
			withDeleted: t.Optional(t.Boolean())
		}),
		response: t.Object({
			items: t.Array(t.Object({
				path: t.String(),
				effect: t.Union([t.Literal('edit'), t.Literal('remove'), t.Literal('bring-back')]),
				state: RestoreStateSchema,
				checked: t.Boolean(),
				targetHash: t.String(),
				insertions: t.Union([t.Number(), t.Null()]),
				deletions: t.Union([t.Number(), t.Null()])
			})),
			deleted: t.Array(t.Object({
				path: t.String(),
				inGit: t.Boolean(),
				checked: t.Boolean(),
				targetHash: t.String()
			})),
			counts: t.Object({
				ready: t.Number(),
				committed: t.Number(),
				changed: t.Number(),
				unsure: t.Number(),
				unavailable: t.Number()
			}),
			tooMany: t.Boolean(),
			uncovered: t.Array(t.Object({
				path: t.String(),
				change: t.Union([t.Literal('added'), t.Literal('edited'), t.Literal('deleted')])
			})),
			historyCleared: t.Boolean()
		})
	}, async ({ data }) => {
		requireSessionAccess(data.sessionId);
		return previewSessionRestore(data.sessionId, data.messageId, data.withDeleted);
	})

	.http('snapshot:restore', {
		data: t.Object({
			messageId: t.String(),
			sessionId: t.String(),
			/** What the user did: taking back a message, or going to a point. */
			kind: t.Optional(t.Union([t.Literal('restore'), t.Literal('undo')])),
			choice: t.Optional(t.Object({
				paths: t.Optional(t.Array(t.String())),
				groups: t.Optional(t.Partial(t.Object({
					ready: t.Boolean(),
					committed: t.Boolean(),
					changed: t.Boolean(),
					unsure: t.Boolean(),
					unavailable: t.Boolean()
				})))
			}))
		}),
		response: t.Object({
			restoredTo: t.Object({
				messageId: t.String(),
				timestamp: t.String()
			}),
			filesRestored: t.Number(),
			broughtBack: t.Number(),
			kept: t.Number(),
			failed: t.Array(t.String()),
			canUndo: t.Boolean()
		})
	}, async ({ data }) => {
		requireSessionAccess(data.sessionId);
		return restoreSessionTo(data.sessionId, data.messageId, data.choice, data.kind);
	})

	/** The last restore, while it can be taken back: offered again after a reload. */
	.http('snapshot:pending-undo', {
		data: t.Object({ sessionId: t.String() }),
		response: t.Object({
			pending: t.Union([
				t.Object({ kind: t.Union([t.Literal('restore'), t.Literal('undo')]), at: t.Number() }),
				t.Null()
			])
		})
	}, async ({ data }) => {
		requireSessionAccess(data.sessionId);
		return { pending: pendingSessionUndo(data.sessionId) };
	})

	.http('snapshot:undo-restore', {
		data: t.Object({ sessionId: t.String() }),
		response: t.Object({ filesRestored: t.Number(), kept: t.Array(t.String()) })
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
		const after = await read(async () => {
			// A link is compared as what it is: the path it points to.
			const link = await fs.readlink(fullPath).catch(() => null);
			return link === null ? fs.readFile(fullPath) : Buffer.from(link);
		});
		const binary = [before, after].some((buffer) => buffer && isBinaryBuffer(buffer));
		const tooLarge = [before, after].some((buffer) => buffer && buffer.length > MAX_COMPARE_BYTES);
		const text = (buffer: Buffer | null) => (buffer && !binary && !tooLarge ? buffer.toString('utf8') : null);
		return { before: text(before), after: text(after), binary, tooLarge };
	});
