import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Elysia } from 'elysia';
import { debug } from '$shared/utils/logger';
import { getClopenDir } from '$backend/utils/paths';
import { SERVER_ENV } from '$backend/utils/env';
import { assertFileBasedMasterKey, stageDatabaseSnapshot } from '$backend/system/database-snapshots';
import { decodeDatabaseBackup, exportCurrentDatabaseBundle, MAX_DATABASE_BACKUP_BYTES } from '$backend/system/database-backup-bundle';
import { requestDevelopmentRestart, requestRestart } from '$backend/update/restart';
import { authenticateRequest, type AuthIdentity } from './bearer-auth';

const BACKUP_CONTENT_TYPE = 'application/vnd.clopen.database-backup';

function authenticatedUser(request: Request): AuthIdentity | Response {
	try {
		return authenticateRequest(request);
	} catch (error) {
		const status = (error as { status?: number }).status ?? 401;
		return new Response(error instanceof Error ? error.message : 'Unauthorized', { status });
	}
}

function requestDatabaseRestart(): boolean {
	if (SERVER_ENV.NODE_ENV === 'development') return requestDevelopmentRestart();
	try {
		requestRestart();
		return true;
	} catch {
		return false;
	}
}

async function receiveBundle(request: Request): Promise<Buffer> {
	const declared = Number(request.headers.get('content-length') ?? '0');
	if (Number.isFinite(declared) && declared > MAX_DATABASE_BACKUP_BYTES) throw new Error('Database backup exceeds the 512 MiB file limit.');
	if (!request.body) throw new Error('Database backup upload is empty.');

	const tempDir = mkdtempSync(join(tmpdir(), 'clopen-db-import-'));
	const tempPath = join(tempDir, 'backup.clopen-backup');
	const writer = Bun.file(tempPath).writer();
	let written = 0;
	try {
		const reader = request.body.getReader();
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value) continue;
			written += value.byteLength;
			if (written > MAX_DATABASE_BACKUP_BYTES) {
				await reader.cancel();
				throw new Error('Database backup exceeds the 512 MiB file limit.');
			}
			writer.write(value);
		}
		await writer.end();
		if (declared > 0 && written !== declared) throw new Error('Database backup upload was incomplete.');
		return readFileSync(tempPath);
	} finally {
		try { await writer.end(); } catch { /* best effort after stream errors */ }
		rmSync(tempDir, { recursive: true, force: true });
	}
}

export const databaseTransferRoute = new Elysia()
	.get('/api/sync/database/export', async ({ request }) => {
		const identity = authenticatedUser(request);
		if (identity instanceof Response) return identity;
		try {
			const bundle = exportCurrentDatabaseBundle(getClopenDir());
			const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
			return new Response(bundle as unknown as BodyInit, {
				headers: {
					'Content-Type': BACKUP_CONTENT_TYPE,
					'Content-Length': String(bundle.byteLength),
					'Content-Disposition': 'attachment; filename="clopen-backup-' + timestamp + '.clopen-backup"',
					'Cache-Control': 'no-store'
				}
			});
		} catch (error) {
			debug.error('database', 'Database backup export failed:', error);
			return new Response(error instanceof Error ? error.message : 'Database backup export failed.', { status: 400 });
		}
	})
	.post('/api/sync/database/import', async ({ request }) => {
		const identity = authenticatedUser(request);
		if (identity instanceof Response) return identity;
		const contentType = (request.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
		if (contentType !== BACKUP_CONTENT_TYPE) return new Response('Upload a .clopen-backup file.', { status: 415 });

		try {
			assertFileBasedMasterKey();
			const bundle = await receiveBundle(request);
			const snapshot = decodeDatabaseBackup(bundle);
			stageDatabaseSnapshot(getClopenDir(), snapshot, 'database-import');
			return Response.json({ staged: true, restarting: requestDatabaseRestart() });
		} catch (error) {
			debug.error('database', 'Database backup import failed:', error);
			return new Response(error instanceof Error ? error.message : 'Database backup import failed.', { status: 400 });
		}
	});
