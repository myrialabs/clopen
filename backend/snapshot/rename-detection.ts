/**
 * Pairing a deleted file with an added one into a rename, the way `git diff -M`
 * does.
 *
 * A snapshot records paths, not moves: a file moved from a/x.ts to b/x.ts is a
 * deletion at the old path and a creation at the new one. Listed as-is, a
 * refactor that moves 59 files reads as 118 changes with every line of every
 * file counted twice — and stops agreeing with the git panel, which reports
 * each move once.
 *
 * The rules are git's, so the two surfaces agree:
 * - Identical content pairs first, preferring a destination with the same file
 *   name, the way git's exact pass does.
 * - The rest pair when their similarity reaches RENAME_THRESHOLD. Similarity is
 *   git's estimate: content is cut into spans (a line, or 64 bytes of one), and
 *   the score is the bytes both sides share over the size of the larger side.
 * - Each side pairs at most once, best score first.
 * - Past RENAME_LIMIT sources × destinations only exact renames are looked for,
 *   as git does past diff.renameLimit.
 */

import { isBinaryBuffer, runSliced, type Resumable } from '$shared/utils/diff-calculator';

/** git's default for -M: half of the larger side has to survive the move. */
export const RENAME_THRESHOLD = 0.5;

/** git's default diff.renameLimit. */
export const RENAME_LIMIT = 1000;

/** git cuts a line longer than this into several spans. */
const MAX_SPAN = 64;

/** Pairs scored between pause points of the cooperative scorer. */
const PAIRS_PER_PAUSE = 64;

/** What similarity is computed over: the size, and each span's byte count. */
export interface Fingerprint {
	size: number;
	spans: Map<string, number>;
}

/** Where fingerprints come from; null when the blob can no longer be read. */
export type FingerprintSource = (hash: string) => Promise<Fingerprint | null>;

/** One path's change, as the snapshot stores it. */
export interface PathChange {
	path: string;
	oldHash: string;
	newHash: string;
}

/** Cut content into spans and count the bytes of each distinct one. */
export function fingerprint(content: Buffer): Fingerprint {
	// git ignores the CR of a CRLF in text, so a line-ending change alone does
	// not make a moved file look unrelated.
	const text = !isBinaryBuffer(content);
	const spans = new Map<string, number>();
	let span: number[] = [];

	const flush = () => {
		if (span.length === 0) return;
		const key = String.fromCharCode(...span);
		spans.set(key, (spans.get(key) ?? 0) + span.length);
		span = [];
	};

	for (let i = 0; i < content.length; i++) {
		const byte = content[i];
		if (text && byte === 0x0d && content[i + 1] === 0x0a) continue;
		span.push(byte);
		if (byte === 0x0a || span.length >= MAX_SPAN) flush();
	}
	flush();

	return { size: content.length, spans };
}

/** An uncached source over any blob reader. */
export function fingerprintsFromBlobs(readBlob: (hash: string) => Promise<Buffer>): FingerprintSource {
	return async (hash) => {
		try {
			return fingerprint(await readBlob(hash));
		} catch {
			return null;
		}
	};
}

/** How much of two files is the same content, 0 to 1. */
export function similarity(a: Fingerprint, b: Fingerprint): number {
	const larger = Math.max(a.size, b.size);
	// An empty file shares nothing with anything; only an exact match pairs it.
	if (a.size === 0 || b.size === 0) return 0;
	// Sizes this far apart cannot reach the threshold — skip the counting.
	if (larger * (1 - RENAME_THRESHOLD) < Math.abs(a.size - b.size)) return 0;

	const [small, big] = a.spans.size <= b.spans.size ? [a.spans, b.spans] : [b.spans, a.spans];
	let shared = 0;
	for (const [key, bytes] of small) {
		const other = big.get(key);
		if (other !== undefined) shared += Math.min(bytes, other);
	}
	return shared / larger;
}

function baseName(path: string): string {
	return path.slice(path.lastIndexOf('/') + 1);
}

interface Candidate {
	from: number;
	to: number;
	score: number;
	sameName: boolean;
}

function* scoreTask(
	deleted: Array<{ index: number; path: string; print: Fingerprint }>,
	added: Array<{ index: number; path: string; print: Fingerprint }>
): Resumable<Candidate[]> {
	const candidates: Candidate[] = [];
	let work = 0;
	for (const dst of added) {
		for (const src of deleted) {
			const score = similarity(src.print, dst.print);
			if (score >= RENAME_THRESHOLD) {
				candidates.push({
					from: src.index,
					to: dst.index,
					score,
					sameName: baseName(src.path) === baseName(dst.path)
				});
			}
			if (++work % PAIRS_PER_PAUSE === 0) yield;
		}
	}
	return candidates;
}

/**
 * Find the renames among a set of changes.
 *
 * Returns destination index → source index, both into `changes`. Only a pure
 * deletion (old side, no new side) can be a source and only a pure creation a
 * destination; anything left unpaired stays what it was.
 */
export async function detectRenames(
	changes: PathChange[],
	fingerprintOf: FingerprintSource
): Promise<Map<number, number>> {
	const pairs = new Map<number, number>();
	const deleted: number[] = [];
	const added: number[] = [];
	changes.forEach((change, index) => {
		if (change.oldHash && !change.newHash) deleted.push(index);
		else if (!change.oldHash && change.newHash) added.push(index);
	});
	if (deleted.length === 0 || added.length === 0) return pairs;

	// Exact pass: same content, same name preferred, otherwise the first one.
	const byHash = new Map<string, number[]>();
	for (const index of deleted) {
		const list = byHash.get(changes[index].oldHash) ?? [];
		list.push(index);
		byHash.set(changes[index].oldHash, list);
	}
	const used = new Set<number>();
	for (const to of added) {
		const sources = byHash.get(changes[to].newHash)?.filter((from) => !used.has(from));
		if (!sources || sources.length === 0) continue;
		const name = baseName(changes[to].path);
		const from = sources.find((index) => baseName(changes[index].path) === name) ?? sources[0];
		used.add(from);
		pairs.set(to, from);
	}

	const restDeleted = deleted.filter((index) => !used.has(index));
	const restAdded = added.filter((index) => !pairs.has(index));
	if (restDeleted.length === 0 || restAdded.length === 0) return pairs;
	if (restDeleted.length * restAdded.length > RENAME_LIMIT * RENAME_LIMIT) return pairs;

	const printed = async (indices: number[], side: 'oldHash' | 'newHash') => {
		const result: Array<{ index: number; path: string; print: Fingerprint }> = [];
		for (const index of indices) {
			const print = await fingerprintOf(changes[index][side]);
			if (print) result.push({ index, path: changes[index].path, print });
		}
		return result;
	};
	const sources = await printed(restDeleted, 'oldHash');
	const destinations = await printed(restAdded, 'newHash');
	if (sources.length === 0 || destinations.length === 0) return pairs;

	// Inexact pass: best score first; a shared file name breaks a tie.
	const candidates = await runSliced(scoreTask(sources, destinations));
	candidates.sort(
		(a, b) =>
			b.score - a.score ||
			Number(b.sameName) - Number(a.sameName) ||
			a.to - b.to ||
			a.from - b.from
	);
	for (const candidate of candidates) {
		if (pairs.has(candidate.to) || used.has(candidate.from)) continue;
		used.add(candidate.from);
		pairs.set(candidate.to, candidate.from);
	}

	return pairs;
}
