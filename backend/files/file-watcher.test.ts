/**
 * File watcher tests.
 *
 * These exercise the real watcher against a real temp directory, because the
 * bugs this code exists to prevent are all about what the OS actually reports:
 * ignored directories still generating events, a rebuilt watcher announcing
 * itself as a file change, and nested directories created after start-up going
 * unwatched (which is only a risk on the platforms where recursion is emulated).
 */

import { describe, expect, mock, test, beforeAll, afterEach } from 'bun:test';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { execGit } from '../git/git-executor';
import { clearNestedRepoCache, findNestedRepoPaths } from '../git/nested-repos';
import { relative } from 'node:path';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

interface Emitted {
	projectId: string;
	event: string;
	payload: Record<string, unknown>;
}

const emitted: Emitted[] = [];

mock.module('$backend/utils/ws', () => ({
	ws: {
		emit: {
			project: (projectId: string, event: string, payload: Record<string, unknown>) => {
				emitted.push({ projectId, event, payload });
			},
			user: () => {},
			global: () => {}
		}
	}
}));

// Imported after the mock so the watcher binds to the stub.
let fileWatcher: typeof import('./file-watcher').fileWatcher;

beforeAll(async () => {
	({ fileWatcher } = await import('./file-watcher'));
});

const tempRoots: string[] = [];

async function makeProject(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), 'clopen-watch-'));
	tempRoots.push(dir);
	return dir;
}

/** Wait until an async `predicate` holds, or fail after `timeout` ms. */
async function waitForAsync(predicate: () => Promise<boolean>, timeout = 8000): Promise<void> {
	const deadline = Date.now() + timeout;
	while (Date.now() < deadline) {
		if (await predicate()) return;
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	throw new Error('Timed out waiting for watcher-driven invalidation');
}

/** Wait until `predicate` holds, or fail after `timeout` ms. */
async function waitFor(predicate: () => boolean, timeout = 4000): Promise<void> {
	const deadline = Date.now() + timeout;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await new Promise((r) => setTimeout(r, 25));
	}
	throw new Error('Timed out waiting for watcher event');
}

function gitRepoPathsFor(projectId: string): string[] {
	return emitted
		.filter((e) => e.projectId === projectId && e.event === 'git:changed')
		.flatMap((e) => e.payload.repoPaths as string[]);
}

async function initRepo(dir: string): Promise<void> {
	await mkdir(dir, { recursive: true });
	await execGit(['init', '-b', 'main', '.'], dir);
	await execGit(['config', 'user.email', 'test@example.com'], dir);
	await execGit(['config', 'user.name', 'Test'], dir);
}

function changesFor(projectId: string): string[] {
	return emitted
		.filter((e) => e.projectId === projectId && e.event === 'files:changed')
		.flatMap((e) => (e.payload.changes as { path: string }[]).map((c) => c.path));
}

afterEach(async () => {
	for (const projectId of fileWatcher.getWatchedProjects()) {
		fileWatcher.releaseProject(projectId);
	}
	emitted.length = 0;
	clearNestedRepoCache();
	await Promise.all(tempRoots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('FileWatcherManager', () => {
	test('reports changes to files in the project root', async () => {
		const root = await makeProject();
		expect(await fileWatcher.startWatching('p1', root)).toBe(true);

		await writeFile(join(root, 'index.ts'), 'export {}');

		await waitFor(() => changesFor('p1').some((p) => p.endsWith('index.ts')));
	});

	test('reports changes in nested directories created after the watch started', async () => {
		const root = await makeProject();
		expect(await fileWatcher.startWatching('p2', root)).toBe(true);

		// A directory that did not exist at start-up: on Linux this only works if
		// the watcher attaches to newly created directories as it sees them.
		const nested = join(root, 'src', 'deep');
		await mkdir(nested, { recursive: true });
		await waitFor(() => changesFor('p2').some((p) => p.endsWith('src')));

		emitted.length = 0;
		await writeFile(join(nested, 'mod.ts'), 'export {}');

		await waitFor(() => changesFor('p2').some((p) => p.endsWith('mod.ts')));
	});

	test('never reports changes inside ignored directories', async () => {
		const root = await makeProject();
		await mkdir(join(root, 'node_modules', 'pkg'), { recursive: true });
		await mkdir(join(root, '.git'), { recursive: true });
		expect(await fileWatcher.startWatching('p3', root)).toBe(true);

		await writeFile(join(root, 'node_modules', 'pkg', 'index.js'), '// noise');
		await writeFile(join(root, '.git', 'COMMIT_EDITMSG'), 'wip');

		// Space the writes out: the platform watchers coalesce bursts and can drop
		// events that land in the same instant, which would make this pass for the
		// wrong reason (or fail on the sentinel write below).
		await new Promise((r) => setTimeout(r, 400));

		// Write a watched file last; once it lands, the ignored writes have had at
		// least as long to arrive, so their absence is meaningful rather than a race.
		await writeFile(join(root, 'app.ts'), 'export {}');
		await waitFor(() => changesFor('p3').some((p) => p.endsWith('app.ts')));

		const paths = changesFor('p3');
		expect(paths.some((p) => p.includes('node_modules'))).toBe(false);
		expect(paths.some((p) => p.includes('.git'))).toBe(false);
	});

	test('reports changes inside dot-directories people and agents edit', async () => {
		// `.agents/` is written by Library; ignoring every dot path
		// left the explorer stale until a reload while root `AGENTS.md` updated live.
		const root = await makeProject();
		await mkdir(join(root, '.agents', 'skills', 'demo'), { recursive: true });
		expect(await fileWatcher.startWatching('p10', root)).toBe(true);
		// Let the mkdir's own event drain first, or the platform watcher folds the
		// write into it and reports only `.agents`.
		await new Promise((r) => setTimeout(r, 400));

		await writeFile(join(root, '.agents', 'skills', 'demo', 'SKILL.md'), '---\nname: demo\n---\n');

		await waitFor(() => changesFor('p10').some((p) => p.endsWith('SKILL.md')));
	});

	test('never reports changes inside heavy dot-directories', async () => {
		const root = await makeProject();
		await mkdir(join(root, '.venv', 'lib'), { recursive: true });
		expect(await fileWatcher.startWatching('p11', root)).toBe(true);

		await writeFile(join(root, '.venv', 'lib', 'site.py'), '# noise');
		await writeFile(join(root, '.notes.md.swp'), 'swap');
		// Spaced out for the same reason as the ignored-directories test above.
		await new Promise((r) => setTimeout(r, 400));

		await writeFile(join(root, 'app.ts'), 'export {}');
		await waitFor(() => changesFor('p11').some((p) => p.endsWith('app.ts')));

		const paths = changesFor('p11');
		expect(paths.some((p) => p.includes('.venv'))).toBe(false);
		expect(paths.some((p) => p.endsWith('.swp'))).toBe(false);
	});

	test('ignores output recognised by its manifest or its contents, not by name', async () => {
		const root = await makeProject();
		await writeFile(join(root, 'Cargo.toml'), '[package]');
		await mkdir(join(root, 'target', 'debug'), { recursive: true });
		await mkdir(join(root, 'myenv', 'lib'), { recursive: true });
		await writeFile(join(root, 'myenv', 'pyvenv.cfg'), 'home = /usr/bin');
		// No `.csproj` here, so `bin/` is source (as Clopen's own is).
		await mkdir(join(root, 'bin'), { recursive: true });
		expect(await fileWatcher.startWatching('p12', root)).toBe(true);
		await new Promise((r) => setTimeout(r, 400));

		await writeFile(join(root, 'target', 'debug', 'app'), 'binary');
		await new Promise((r) => setTimeout(r, 400));
		await writeFile(join(root, 'myenv', 'lib', 'site.py'), '# noise');
		await new Promise((r) => setTimeout(r, 400));

		await writeFile(join(root, 'bin', 'cli.ts'), 'export {}');
		await waitFor(() => changesFor('p12').some((p) => p.endsWith('cli.ts')));

		const paths = changesFor('p12');
		expect(paths.some((p) => p.includes(join('target', 'debug')))).toBe(false);
		expect(paths.some((p) => p.includes(join('myenv', 'lib')))).toBe(false);
	});

	test('stops reporting a directory once it declares itself a cache', async () => {
		const root = await makeProject();
		await mkdir(join(root, 'scratch'), { recursive: true });
		expect(await fileWatcher.startWatching('p13', root)).toBe(true);
		await new Promise((r) => setTimeout(r, 400));

		await writeFile(join(root, 'scratch', 'before.txt'), 'seen');
		await waitFor(() => changesFor('p13').some((p) => p.endsWith('before.txt')));

		await writeFile(join(root, 'scratch', 'CACHEDIR.TAG'), 'Signature: 8a477f597d28d172789f06886806bc55');
		await new Promise((r) => setTimeout(r, 400));
		await writeFile(join(root, 'scratch', 'after.txt'), 'noise');
		await new Promise((r) => setTimeout(r, 400));

		await writeFile(join(root, 'app.ts'), 'export {}');
		await waitFor(() => changesFor('p13').some((p) => p.endsWith('app.ts')));

		expect(changesFor('p13').some((p) => p.endsWith('after.txt'))).toBe(false);
	});

	test('does not emit an empty change list', async () => {
		const root = await makeProject();
		expect(await fileWatcher.startWatching('p4', root)).toBe(true);

		await writeFile(join(root, 'a.ts'), 'export {}');
		await waitFor(() => changesFor('p4').length > 0);

		const empties = emitted.filter(
			(e) => e.event === 'files:changed' && (e.payload.changes as unknown[]).length === 0
		);
		expect(empties).toHaveLength(0);
	});

	test('reports changes while files are still being written', async () => {
		const root = await makeProject();
		expect(await fileWatcher.startWatching('p-steady', root)).toBe(true);

		// Closer together than the debounce, so things never go quiet.
		for (let i = 0; i < 20; i++) {
			await writeFile(join(root, `step-${i}.txt`), String(i));
			await new Promise((resolve) => setTimeout(resolve, 150));
		}
		expect(changesFor('p-steady').length).toBeGreaterThan(0);
	}, 10000);

	test('tracks dirty files for the snapshot system', async () => {
		const root = await makeProject();
		expect(await fileWatcher.startWatching('p5', root)).toBe(true);

		await writeFile(join(root, 'tracked.ts'), 'export {}');
		await waitFor(() => fileWatcher.getDirtyFiles('p5').has('tracked.ts'));

		fileWatcher.clearDirtyFiles('p5');
		expect(fileWatcher.getDirtyFiles('p5').size).toBe(0);
	});

	test('watches a sub-repo created while the project is already open', async () => {
		// `findNestedRepoPaths` caches its walk for a few seconds, and the panel
		// warms that cache constantly — every `git:status` and `git:branches`
		// goes through it. `scheduleGitTargetsRefresh` then re-resolves 1.5s
		// after an unknown `.git` shows up, well inside the TTL, so it would be
		// answered from a walk taken before the new repo existed. The git dir
		// would stay unaccounted for, `syncGitWatchers` would file it under
		// `rejectedGitDirs` — which is permanent — and `routeGitEvent` would
		// then refuse to schedule another refresh for it. The sub-repo would go
		// unwatched for as long as the project stayed open.
		const root = await makeProject();
		await initRepo(root);

		// Warm the cache the way the panel does, before the sub-repo exists.
		expect(await findNestedRepoPaths(root)).toEqual([]);

		expect(await fileWatcher.startWatching('p7', root)).toBe(true);

		const sub = join(root, 'packages', 'widget');
		await initRepo(sub);

		// The refresh announces itself by emitting for the project root once the
		// repo set has been re-resolved.
		await waitFor(() => gitRepoPathsFor('p7').includes(root), 10000);

		emitted.length = 0;
		// Space this out: the platform watchers coalesce bursts, and this write
		// has to be seen on its own to mean anything.
		await new Promise((resolve) => setTimeout(resolve, 400));
		await writeFile(join(sub, '.git', 'index'), 'stand-in for a real index write');

		await waitFor(() => gitRepoPathsFor('p7').includes(sub), 10000);
		// 20s, not bun's 5s default: this test cannot finish faster than the
		// watcher's own debounces (1.5s to re-resolve git targets, 0.5s to emit)
		// plus two `git init`s and the spacing write.
	}, 20000);

	test('the watcher forwards path events to sub-repo discovery', async () => {
		// Discovery leans on this watcher instead of a short clock, so raw paths
		// have to reach it. There are two forwarding points — the working-tree
		// handler and the git dir handles, which are a separate event source and
		// the only one for `.git` on Linux — and this pins that AT LEAST ONE of
		// them is live. It deliberately does not pin which: the two overlap on a
		// real filesystem, and asserting on one would only pass by accident of
		// which handle the platform happened to report an event through.
		//
		// Which path means what is pinned exactly, and without timing, by the
		// `notifyPathChanged` tests in nested-repos.test.ts — `.gitignore`,
		// `.git/info/exclude`, a `.git` appearing, and an ordinary write that
		// must NOT invalidate anything.
		//
		// Direction matters. Going the other way — a repo that only becomes
		// visible once an ignore rule is dropped — tests nothing: an unreported
		// repo's `.git` is one the watcher does not know, so its first event
		// triggers the unknown-git-dir refresh and the repo set is invalidated
		// by that path whether or not anything is forwarded. Starting from a
		// REPORTED repo keeps its git dir known.
		const root = await makeProject();
		await initRepo(root);
		await initRepo(join(root, 'themes', 'mytheme'));

		expect(await fileWatcher.startWatching('p8', root)).toBe(true);
		expect((await findNestedRepoPaths(root)).map((repo) => relative(root, repo))).toEqual([
			join('themes', 'mytheme')
		]);

		// Space it out: the platform watchers coalesce bursts, and this write has
		// to be seen on its own to mean anything.
		await new Promise((resolve) => setTimeout(resolve, 400));
		// `themes/` is now ignored, so the still-pristine repo inside it has to
		// prove local work before it is listed — and it has none.
		await writeFile(join(root, '.gitignore'), 'themes/\n');

		await waitForAsync(async () => (await findNestedRepoPaths(root)).length === 0);
		// Same reason as the test above — the debounces alone outlast bun's 5s
		// default.
	}, 20000);

	test('stops watching once the last viewer leaves', async () => {
		const root = await makeProject();
		expect(await fileWatcher.addViewer('conn-a', 'p6', root)).toBe(true);
		expect(await fileWatcher.addViewer('conn-b', 'p6', root)).toBe(true);

		fileWatcher.removeViewer('conn-a', 'p6');
		expect(fileWatcher.isWatching('p6')).toBe(true);

		fileWatcher.removeViewer('conn-b', 'p6');
		expect(fileWatcher.isWatching('p6')).toBe(false);
	});
});
