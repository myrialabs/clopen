#!/usr/bin/env bun

/**
 * Write the launcher fingerprint into package.json before publishing.
 *
 * The npm registry serves the published package.json as the `latest`
 * document, so a running Clopen can read this field before it installs an
 * update and say up front whether the update changes the launcher — in which
 * case restarting from the UI is not enough (shared/utils/launcher-fingerprint.ts).
 * Runs from `prepublishOnly`; the stamped package.json is only ever the one in
 * the publishing checkout. It exits non-zero on anything suspect, and a failing
 * `prepublishOnly` stops `npm publish` before anything is sent — the only point
 * where a check can still stop a release.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { LAUNCHER_ENTRY, computeLauncherFingerprint, launcherClosure, launcherPackageImports } from '../shared/utils/launcher-fingerprint';

const root = join(import.meta.dir, '..');
const path = join(root, 'package.json');
const pkg = JSON.parse(readFileSync(path, 'utf-8')) as Record<string, unknown>;

// A closure without the supervisor means the import walk broke (a moved file,
// a resolver change) and the fingerprint would describe the wrong code.
const closure = launcherClosure(root);
for (const required of [LAUNCHER_ENTRY, 'shared/utils/process-supervisor.ts']) {
	if (!closure.includes(required)) {
		console.error(`Launcher fingerprint: ${required} is missing from the closure (${closure.join(', ')})`);
		process.exit(1);
	}
}

// The fingerprint covers project files only; a package the launcher imports
// would change on update unseen, and Restart now would be offered wrongly.
const packages = launcherPackageImports(root);
if (packages.length > 0) {
	console.error(`Launcher fingerprint: the launcher imports packages it cannot cover (${packages.join(', ')})`);
	process.exit(1);
}

const fingerprint = computeLauncherFingerprint(root);
pkg.clopenLauncherFingerprint = fingerprint;
writeFileSync(path, `${JSON.stringify(pkg, null, 2)}\n`);

const written = (JSON.parse(readFileSync(path, 'utf-8')) as Record<string, unknown>).clopenLauncherFingerprint;
if (written !== fingerprint) {
	console.error('Launcher fingerprint: package.json did not keep the stamped value');
	process.exit(1);
}

console.log(`Stamped launcher fingerprint ${fingerprint} (${closure.length} files)`);
