/**
 * The real host behind an SSH alias.
 *
 * Two accounts on one service are usually told apart in `~/.ssh/config`:
 *
 *   Host github-work
 *     HostName github.com
 *     IdentityFile ~/.ssh/id_work
 *
 * and the remote then reads `git@github-work:acme/web.git`. Its hostname names
 * no service, so without this every such repository looked unhosted — no
 * GitHub view, no links, no CI. `ssh -G` prints the configuration ssh would
 * actually use, `Match` and `Include` blocks applied, which is the only reading
 * of that file that cannot disagree with ssh itself.
 */

import { debug } from '$shared/utils/logger';

const SSH_TIMEOUT_MS = 3_000;
const CACHE_TTL_MS = 10 * 60 * 1000;

const cache = new Map<string, { host: string; at: number }>();

/** `HostName` for an ssh host or alias, lowercased. The input itself when ssh says nothing else. */
export async function resolveSshHost(host: string): Promise<string> {
	const key = host.toLowerCase();
	const cached = cache.get(key);
	if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.host;

	const resolved = await askSsh(key);
	cache.set(key, { host: resolved, at: Date.now() });
	return resolved;
}

async function askSsh(host: string): Promise<string> {
	// An argument starting with `-` would be read as an option, and a host
	// never legitimately contains whitespace.
	if (!host || host.startsWith('-') || /\s/.test(host)) return host;
	const binary = Bun.which('ssh');
	if (!binary) return host;

	try {
		const proc = Bun.spawn([binary, '-G', host], { stdin: 'ignore', stdout: 'pipe', stderr: 'ignore' });
		const timer = setTimeout(() => proc.kill(), SSH_TIMEOUT_MS);
		const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
		clearTimeout(timer);
		if (code !== 0) return host;
		const line = stdout.split('\n').find((entry) => entry.startsWith('hostname '));
		const resolved = line?.slice('hostname '.length).trim().toLowerCase();
		return resolved || host;
	} catch (error) {
		debug.warn('git-hosting', `Could not ask ssh about "${host}":`, error);
		return host;
	}
}

/** The same remote with its host replaced, so adapters see the service's real hostname. */
export function withHost(url: string, host: string): string {
	const trimmed = url.trim();
	const scp = /^((?:[^@/]+@)?)([^/:]+):(?!\/\/)(.+)$/.exec(trimmed);
	if (scp) return `${scp[1]}${host}:${scp[3]}`;
	try {
		const parsed = new URL(trimmed);
		parsed.hostname = host;
		return parsed.toString();
	} catch {
		return url;
	}
}

/** True for remotes ssh carries — the only ones an alias can appear in. */
export function isSshRemote(url: string): boolean {
	const trimmed = url.trim();
	return trimmed.startsWith('ssh://') || /^(?:[^@/]+@)?[^/:]+:(?!\/\/)/.test(trimmed);
}
