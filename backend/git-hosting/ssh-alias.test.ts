/**
 * Reading an SSH alias's host out of a remote, and putting the real one back.
 *
 * `git@github-work:acme/web.git` names no service until the alias is resolved;
 * these pin the two pure halves — which remotes can carry an alias, and the
 * rewrite that hands adapters the service's real hostname.
 */

import { describe, expect, test } from 'bun:test';
import { isSshRemote, withHost } from './ssh-alias';
import { parseRemoteUrl } from './urls';

describe('isSshRemote', () => {
	test('scp-style and ssh:// remotes can carry an alias', () => {
		expect(isSshRemote('git@github-work:acme/web.git')).toBe(true);
		expect(isSshRemote('github-work:acme/web.git')).toBe(true);
		expect(isSshRemote('ssh://git@github-work/acme/web.git')).toBe(true);
	});

	test('https remotes and local paths cannot', () => {
		expect(isSshRemote('https://github.com/acme/web.git')).toBe(false);
		expect(isSshRemote('/srv/repos/web.git')).toBe(false);
	});
});

describe('withHost', () => {
	test('rewrites an scp-style alias, keeping the user and the path', () => {
		const url = withHost('git@github-work:acme/web.git', 'github.com');
		expect(url).toBe('git@github.com:acme/web.git');
		expect(parseRemoteUrl(url)).toEqual({ host: 'github.com', path: 'acme/web' });
	});

	test('rewrites an ssh:// alias, keeping the port', () => {
		const url = withHost('ssh://git@gitlab-corp:2222/group/sub/app.git', 'gitlab.example.com');
		expect(parseRemoteUrl(url)).toEqual({ host: 'gitlab.example.com', path: 'group/sub/app' });
		expect(url).toContain(':2222/');
	});
});
