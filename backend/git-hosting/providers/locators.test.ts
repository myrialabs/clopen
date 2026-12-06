import { describe, expect, test } from 'bun:test';
import { githubAdapter } from './github';
import { gitlabAdapter } from './gitlab';
import { giteaAdapter } from './gitea';
import { bitbucketAdapter } from './bitbucket';
import { rollUp } from '../ci';

describe('locatorFromRemote', () => {
	test('GitHub takes owner/repo and rejects lookalike hosts', () => {
		expect(githubAdapter.locatorFromRemote('git@github.com:acme/web.git', {})).toBe('acme/web');
		expect(githubAdapter.locatorFromRemote('https://evilgithub.com/acme/web.git', {})).toBeNull();
		expect(githubAdapter.locatorFromRemote('git@github.com:acme/web.git', { baseUrl: 'https://ghe.example.com' })).toBeNull();
	});

	test('GitLab keeps every group level', () => {
		expect(gitlabAdapter.locatorFromRemote('git@gitlab.com:group/sub/project.git', {})).toBe('group/sub/project');
		expect(gitlabAdapter.locatorFromRemote('https://gitlab.example.com/a/b.git', { baseUrl: 'gitlab.example.com' })).toBe('a/b');
		expect(gitlabAdapter.locatorFromRemote('https://gitlab.com/a/b.git', { baseUrl: 'gitlab.example.com' })).toBeNull();
	});

	test('GitLab cuts a web page path back to the project', () => {
		expect(gitlabAdapter.locatorFromRemote('https://gitlab.com/group/project/-/tree/main', {})).toBe('group/project');
	});

	test('Gitea served under a sub-path still yields owner/name', () => {
		expect(giteaAdapter.locatorFromRemote('https://git.example.com/gitea/acme/web.git', { baseUrl: 'https://git.example.com/gitea' })).toBe('acme/web');
	});

	test('Gitea without a server answers for nothing', () => {
		expect(giteaAdapter.locatorFromRemote('https://git.example.com/acme/web.git', {})).toBeNull();
	});

	test('Bitbucket', () => {
		expect(bitbucketAdapter.locatorFromRemote('git@bitbucket.org:team/repo.git', {})).toBe('team/repo');
		expect(bitbucketAdapter.locatorFromRemote('git@github.com:team/repo.git', {})).toBeNull();
	});
});

describe('links', () => {
	test('each service uses its own URL shapes', () => {
		expect(githubAdapter.links({}, 'acme/web').commit).toBe('https://github.com/acme/web/commit/{sha}');
		expect(gitlabAdapter.links({}, 'g/p').branch).toBe('https://gitlab.com/g/p/-/tree/{branch}');
		expect(giteaAdapter.links({ baseUrl: 'https://git.example.com' }, 'a/b').file).toBe('https://git.example.com/a/b/src/branch/{ref}/{path}');
		expect(bitbucketAdapter.links({}, 'a/b').fileLine).toBe('#lines-{line}');
	});
});

describe('git usernames', () => {
	test('match what each service expects alongside a token', () => {
		expect(githubAdapter.gitUsername({})).toBe('x-access-token');
		expect(gitlabAdapter.gitUsername({})).toBe('oauth2');
		expect(giteaAdapter.gitUsername({ login: 'octocat' })).toBe('octocat');
		expect(bitbucketAdapter.gitUsername({})).toBe('x-bitbucket-api-token-auth');
	});
});

describe('rollUp', () => {
	test('any failure fails, then any pending is pending', () => {
		expect(rollUp('a', ['success', 'failure', 'pending'], null).state).toBe('failure');
		expect(rollUp('a', ['success', 'pending'], null).state).toBe('pending');
		expect(rollUp('a', ['success', 'success'], null)).toMatchObject({ state: 'success', summary: '2 of 2 checks passed' });
	});

	test('no signals is "none", not a pass', () => {
		expect(rollUp('a', [], 'https://x').state).toBe('none');
	});
});
