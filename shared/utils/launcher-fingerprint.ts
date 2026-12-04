/**
 * A fingerprint of the code the `clopen` launcher keeps running.
 *
 * The launcher (bin/clopen.ts) is the process in the user's terminal: it owns
 * the terminal, forwards Ctrl+C, and starts a fresh core whenever the server
 * restarts onto an update (launcher-protocol.ts). Everything below it is read
 * from disk again then, but the launcher itself keeps running the code it
 * started with. So an update that changes the launcher still needs the user to
 * restart `clopen` by hand — and this is how Clopen tells: the launcher's
 * fingerprint when it started, against the fingerprint of what is on disk now
 * (or of the version about to be installed).
 *
 * The files are found, not listed: the static imports of bin/clopen.ts are
 * followed through every project file they reach, so a new import is covered
 * without anyone remembering to add it. Dynamic imports are left out on
 * purpose — the commands (bin/cli.ts) run once, before the launcher settles
 * into its loop, or per command in a process that starts fresh each time.
 *
 * The launcher may only import builtins and project files: a dependency from
 * node_modules would change on update without changing the fingerprint, so
 * Restart now would be offered while part of the launcher was out of date.
 * launcherPackageImports() exists to keep that list empty.
 */

import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';

/** Carries the running launcher's fingerprint to the server it starts. */
export const LAUNCHER_FINGERPRINT_ENV = 'CLOPEN_LAUNCHER_FINGERPRINT';

/** The launcher entry, relative to the package root. */
export const LAUNCHER_ENTRY = 'bin/clopen.ts';

const transpiler = new Bun.Transpiler({ loader: 'ts' });

function staticImports(source: string): string[] {
	// The shebang is not TypeScript; the transpiler rejects it.
	const code = source.startsWith('#!') ? source.slice(source.indexOf('\n') + 1) : source;
	return transpiler.scanImports(code).filter(entry => entry.kind === 'import-statement').map(entry => entry.path);
}

interface LauncherGraph {
	/** Project files, relative to the package root, sorted. */
	files: string[];
	/** Imports that resolve to a package rather than a project file or a builtin. */
	packages: string[];
}

function walkLauncher(packageRoot: string): LauncherGraph {
	// Resolution hands back real paths (macOS: /var is /private/var), so the
	// root has to be one too for the relative paths below to mean anything.
	const root = realpathSync(packageRoot);
	const seen = new Set<string>();
	const packages = new Set<string>();
	const pending = [join(root, LAUNCHER_ENTRY)];

	while (pending.length > 0) {
		const file = pending.pop()!;
		if (seen.has(file)) continue;
		seen.add(file);
		for (const specifier of staticImports(readFileSync(file, 'utf-8'))) {
			let resolved: string;
			try {
				resolved = Bun.resolveSync(specifier, dirname(file));
			} catch {
				packages.add(specifier);
				continue;
			}
			// Builtins resolve to their bare name.
			if (!isAbsolute(resolved)) continue;
			// Judged relative to the root: an installed Clopen itself lives inside a
			// node_modules folder, so the absolute path always contains one.
			const path = relative(root, resolved);
			if (path.startsWith('..') || path.split(sep).includes('node_modules')) {
				packages.add(specifier);
				continue;
			}
			pending.push(resolved);
		}
	}

	return {
		files: [...seen].map(file => relative(root, file).split(sep).join('/')).sort(),
		packages: [...packages].sort()
	};
}

/** Every project file the launcher loads up front, relative to `packageRoot`, sorted. */
export function launcherClosure(packageRoot: string): string[] {
	return walkLauncher(packageRoot).files;
}

/**
 * Packages the launcher imports. The fingerprint only covers project files, so
 * a package here would change without the fingerprint noticing; it has to stay
 * empty (the test and the publish stamp both fail otherwise).
 */
export function launcherPackageImports(packageRoot: string): string[] {
	return walkLauncher(packageRoot).packages;
}

export function computeLauncherFingerprint(packageRoot: string): string {
	const hash = createHash('sha256');
	for (const file of launcherClosure(packageRoot)) {
		hash.update(file).update('\0').update(readFileSync(join(packageRoot, file))).update('\0');
	}
	return hash.digest('hex').slice(0, 16);
}
