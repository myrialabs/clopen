/**
 * What the AI changed in this chat: one turn, or the whole chat net.
 *
 * Read from checkpoint snapshots — the same record the AI-changes panel shows
 * — so a change made by a shell command counts as much as one made by an edit
 * tool. Only turns still on the active branch are offered: a restored-away
 * turn describes nothing on disk.
 */

import type { MentionCandidate } from '$shared/types/mentions';
import type { SessionScopedChanges } from '$shared/types/database/schema';
import { buildContextDocument, type ContextSection } from '$shared/utils/context-document';
import { loadMessage } from '$shared/utils/message-formatter';
import { snapshotQueries } from '$backend/database/queries';
import { extractMessageText } from '$backend/snapshot/helpers';
import { excerptPrompt, netChangeRuns, statusOf } from '$backend/snapshot/turn-changes';
import { blobFingerprints } from '$backend/snapshot/blob-fingerprints';
import { detectRenames, type PathChange } from '$backend/snapshot/rename-detection';
import { activeCheckpoints, parseSessionChanges, readTextBlob } from '$backend/ws/snapshot/changes';
import { unifiedDiff } from '../diff';
import { ago, rank, wants } from '../shared';
import { type MentionContext, type MentionSource } from '../types';

const CATEGORY = 'ai-changes';

interface Turn {
	checkpointId: string;
	index: number;
	prompt: string;
	at: string;
	changes: SessionScopedChanges;
}

/** How long a chat's turn list is reused: the picker asks on every keystroke. */
const TURNS_TTL_MS = 10_000;
const turnsCache = new Map<string, { at: number; turns: Turn[] }>();

/** The turns that changed something, oldest first — read once per few keystrokes. */
function turnsOf(chatSessionId: string | null): Turn[] {
	if (!chatSessionId) return [];
	const hit = turnsCache.get(chatSessionId);
	if (hit && Date.now() - hit.at < TURNS_TTL_MS) return hit.turns;
	const turns = readTurns(chatSessionId);
	turnsCache.set(chatSessionId, { at: Date.now(), turns });
	if (turnsCache.size > 50) turnsCache.delete(turnsCache.keys().next().value!);
	return turns;
}

function readTurns(chatSessionId: string): Turn[] {
	return activeCheckpoints(chatSessionId)
		.map((checkpoint, i) => ({
			checkpointId: checkpoint.id,
			index: i + 1,
			prompt: excerptPrompt(extractMessageText(loadMessage(checkpoint)).replace(/\s+/g, ' ').trim(), 120),
			at: checkpoint.created_at,
			changes: parseSessionChanges(snapshotQueries.getByMessageId(checkpoint.id)?.session_changes)
		}))
		.filter((turn) => Object.keys(turn.changes).length > 0);
}

function rows(ctx: MentionContext): MentionCandidate[] {
	const turns = turnsOf(ctx.chatSessionId);
	if (turns.length === 0) return [];
	const files = new Set(turns.flatMap((turn) => Object.keys(turn.changes)));
	return [
		{
			key: 'ai-changes:all', kind: 'ai-changes', group: 'AI changes', label: 'Everything this chat changed',
			detail: `${files.size} ${files.size === 1 ? 'file' : 'files'} over ${turns.length} ${turns.length === 1 ? 'turn' : 'turns'}`,
			icon: 'lucide:sparkles', ref: {}
		},
		...[...turns].reverse().map((turn) => {
			const count = Object.keys(turn.changes).length;
			return {
				key: `ai-changes:${turn.checkpointId}`, kind: 'ai-changes' as const, group: 'AI changes',
				label: `Turn ${turn.index}: ${turn.prompt || '(no text)'}`,
				detail: `${count} ${count === 1 ? 'file' : 'files'} · ${ago(turn.at)}`, icon: 'lucide:sparkles' as const,
				ref: { checkpointId: turn.checkpointId }
			};
		})
	];
}

export const aiChangesSource: MentionSource = {
	kinds: ['ai-changes'],

	categories(ctx) {
		const turns = turnsOf(ctx.chatSessionId);
		if (turns.length === 0) return [];
		return [{ id: CATEGORY, label: 'AI changes', detail: `${turns.length} ${turns.length === 1 ? 'turn' : 'turns'} in this chat`, icon: 'lucide:sparkles', group: 'Chats' }];
	},

	async list(ctx, request) {
		const mode = wants(request.category, CATEGORY);
		if (!mode) return [];
		const all = rows(ctx);
		if (mode === 'root') return request.query.trim() ? rank(all, request.query, (row) => [row.label, 'ai changes'], 2) : [];
		return rank(all, request.query, (row) => [row.label], request.limit);
	},

	async capture(ctx, _kind, ref) {
		// A capture reads the chat as it is now, not as it was a few seconds ago.
		const turns = ctx.chatSessionId ? readTurns(ctx.chatSessionId) : [];
		const checkpointId = typeof ref.checkpointId === 'string' ? ref.checkpointId : null;
		const chosen = checkpointId ? turns.filter((turn) => turn.checkpointId === checkpointId) : turns;
		if (chosen.length === 0) throw new Error('Those changes are no longer on this branch');

		// Net over the turns, folded the way the AI-changes panel folds them: an
		// edit made between two turns (the user's, another chat's) breaks the run
		// rather than being passed off as this chat's.
		const changes: PathChange[] = [];
		for (const [path, runs] of netChangeRuns(chosen.map((turn) => turn.changes))) {
			for (const run of runs) changes.push({ path, ...run });
		}
		// A move is one change with the edits it carried, not a whole file
		// deleted and a whole file added.
		const renames = await detectRenames(changes, blobFingerprints);
		const renamedAway = new Set(renames.values());

		const sections: ContextSection[] = [];
		const summary: string[] = [];
		for (let index = 0; index < changes.length; index++) {
			if (renamedAway.has(index)) continue;
			const { path, newHash } = changes[index];
			const from = renames.get(index);
			const source = from === undefined ? null : changes[from];
			const oldHash = source ? source.oldHash : changes[index].oldHash;
			const status = source ? 'renamed' : statusOf(oldHash, newHash);
			const title = source ? `${source.path} → ${path}` : path;
			summary.push(`${status.padEnd(8)} ${title}`);
			const before = oldHash ? await readTextBlob(oldHash) : '';
			const after = newHash ? await readTextBlob(newHash) : '';
			if (before === null || after === null) {
				sections.push({ title, body: `Binary file ${status}.` });
				continue;
			}
			// An untouched move has no diff to show; say what happened instead.
			const diff = await unifiedDiff(path, before, after, source?.path);
			sections.push(diff ? { title, body: diff, fence: 'diff' } : { title, body: 'Moved without changes.' });
		}

		const label = checkpointId ? `Turn ${chosen[0].index}: ${chosen[0].prompt || '(no text)'}` : 'Everything this chat changed';
		return {
			documents: [buildContextDocument({
				kind: 'ai-changes',
				label,
				detail: `${summary.length} ${summary.length === 1 ? 'file' : 'files'}`,
				facts: [['Turns', chosen.map((turn) => turn.index).join(', ')]],
				sections: [{ title: 'Files', body: summary.join('\n') || 'Nothing left changed.', fence: '' }, ...sections]
			})]
		};
	}
};
