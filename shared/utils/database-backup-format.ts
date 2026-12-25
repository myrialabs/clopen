export const DATABASE_BACKUP_MAGIC = 'CLOPEN-DB-BUNDLE\n';
export const DATABASE_BACKUP_FORMAT = 'clopen-database-backup';
export const DATABASE_BACKUP_VERSION = 1;
export const DATABASE_BACKUP_MAX_HEADER_BYTES = 64 * 1024;
export const MAX_DATABASE_BACKUP_BYTES = 512 * 1024 * 1024;

export interface DatabaseBackupManifest {
	format: typeof DATABASE_BACKUP_FORMAT;
	version: typeof DATABASE_BACKUP_VERSION;
	createdAt: string;
	databaseBytes: number;
	keyBytes: number;
	databaseSha256: string;
	keySha256: string;
}

const MAGIC_BYTES = new TextEncoder().encode(DATABASE_BACKUP_MAGIC);
const SHA256_PATTERN = /^[0-9a-f]{64}$/;

export function parseDatabaseBackupManifest(
	header: Uint8Array,
	totalBytes: number
): { manifest: DatabaseBackupManifest; payloadStart: number } {
	if (!Number.isSafeInteger(totalBytes) || totalBytes < 0 || totalBytes > MAX_DATABASE_BACKUP_BYTES) {
		throw new Error('Database backup size is invalid.');
	}
	if (header.byteLength < MAGIC_BYTES.length) throw new Error('This is not a Clopen database backup.');
	if (!MAGIC_BYTES.every((byte, index) => header[index] === byte)) throw new Error('This is not a Clopen database backup.');
	if (header.byteLength < MAGIC_BYTES.length + 4 || totalBytes < MAGIC_BYTES.length + 4) throw new Error('Database backup is incomplete.');

	const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
	const headerLength = view.getUint32(MAGIC_BYTES.length, false);
	if (headerLength < 2 || headerLength > DATABASE_BACKUP_MAX_HEADER_BYTES) throw new Error('Database backup manifest is invalid.');

	const headerStart = MAGIC_BYTES.length + 4;
	const payloadStart = headerStart + headerLength;
	if (payloadStart > header.byteLength) throw new Error('Database backup is incomplete.');

	let value: unknown;
	try {
		value = JSON.parse(new TextDecoder().decode(header.subarray(headerStart, payloadStart)));
	} catch {
		throw new Error('Database backup manifest is malformed.');
	}
	if (!value || typeof value !== 'object') throw new Error('Database backup manifest is malformed.');

	const manifest = value as Partial<DatabaseBackupManifest>;
	if (manifest.format !== DATABASE_BACKUP_FORMAT || manifest.version !== DATABASE_BACKUP_VERSION) {
		throw new Error('This database backup format is not supported.');
	}
	if (
		typeof manifest.createdAt !== 'string' || !Number.isFinite(Date.parse(manifest.createdAt)) ||
		typeof manifest.databaseBytes !== 'number' || !Number.isSafeInteger(manifest.databaseBytes) || manifest.databaseBytes < 1 ||
		typeof manifest.keyBytes !== 'number' || !Number.isSafeInteger(manifest.keyBytes) || manifest.keyBytes < 1 ||
		typeof manifest.databaseSha256 !== 'string' || !SHA256_PATTERN.test(manifest.databaseSha256) ||
		typeof manifest.keySha256 !== 'string' || !SHA256_PATTERN.test(manifest.keySha256)
	) {
		throw new Error('Database backup manifest is invalid.');
	}

	const payloadEnd = payloadStart + manifest.databaseBytes + manifest.keyBytes;
	if (!Number.isSafeInteger(payloadEnd) || payloadEnd !== totalBytes) {
		throw new Error('Database backup file is incomplete or contains extra data.');
	}
	return { manifest: manifest as DatabaseBackupManifest, payloadStart };
}
