/**
 * The production `FingerprintSource`: each blob is read and cut into spans once.
 *
 * Blobs are content-addressed, so a fingerprint never goes stale. Rename
 * detection runs on every turn list, every pending-changes poll and every
 * checkpoint header, and without this each of them would re-read every
 * unpaired file of a turn. Bounded by bytes, oldest out first — a fingerprint
 * costs about as much memory as the file it describes.
 */

import { blobStore } from './blob-store';
import { MAX_COMPARED_BYTES } from './turn-changes';
import { fingerprint, type Fingerprint, type FingerprintSource } from './rename-detection';

const MAX_CACHED_BYTES = 32 * 1024 * 1024;

const cache = new Map<string, Fingerprint>();
let cachedBytes = 0;

function remember(hash: string, print: Fingerprint): void {
	// A file larger than the whole budget would only evict everything else.
	// Two concurrent misses on one blob both land here; count it once.
	if (print.size > MAX_CACHED_BYTES || cache.has(hash)) return;
	cache.set(hash, print);
	cachedBytes += print.size;
	while (cachedBytes > MAX_CACHED_BYTES) {
		const oldest = cache.keys().next().value;
		if (oldest === undefined) break;
		cachedBytes -= cache.get(oldest)!.size;
		cache.delete(oldest);
	}
}

export const blobFingerprints: FingerprintSource = async (hash) => {
	const cached = cache.get(hash);
	if (cached) return cached;
	try {
		const content = await blobStore.readBlob(hash);
		if (content.length > MAX_COMPARED_BYTES) return null;
		const print = fingerprint(content);
		remember(hash, print);
		return print;
	} catch {
		return null;
	}
};
