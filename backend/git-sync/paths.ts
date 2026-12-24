import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { getClopenDir } from '$backend/utils/paths';

export function getGitSyncDataDir(clopenDir = getClopenDir()): string {
	const syncDir = join(clopenDir, 'sync');
	mkdirSync(syncDir, { recursive: true, mode: 0o700 });
	return syncDir;
}
