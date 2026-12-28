import { expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ensurePrivateDir } from './private-dir';

test.if(process.platform !== 'win32')('the data folder is closed to other users, an existing one too', () => {
	const root = mkdtempSync(join(tmpdir(), 'clopen-private-'));
	try {
		ensurePrivateDir(join(root, 'new'));
		expect(statSync(join(root, 'new')).mode & 0o777).toBe(0o700);
		chmodSync(root, 0o755);
		ensurePrivateDir(root);
		expect(statSync(root).mode & 0o777).toBe(0o700);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
