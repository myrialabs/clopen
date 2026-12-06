/**
 * Claude sign-in: the two credentials an account may hold, and every shape a
 * pasted code arrives in.
 */

import { describe, expect, test } from 'bun:test';
import { claudeAccessToken, createClaudeAuthorization, parseAuthorizationInput, parseClaudeCredential, serializeClaudeCredential } from './oauth';

describe('parseClaudeCredential', () => {
	test('a raw token is a setup token from before', () => {
		expect(parseClaudeCredential('sk-ant-oat01-abc')).toEqual({ kind: 'setup-token', token: 'sk-ant-oat01-abc' });
		expect(claudeAccessToken('sk-ant-oat01-abc')).toBe('sk-ant-oat01-abc');
	});

	test('a sign-in round-trips', () => {
		const stored = serializeClaudeCredential({ kind: 'oauth', access: 'a', refresh: 'r', expires: 123 });
		expect(parseClaudeCredential(stored)).toEqual({ kind: 'oauth', access: 'a', refresh: 'r', expires: 123 });
		expect(claudeAccessToken(stored)).toBe('a');
	});

	test('empty or unrecognised JSON is no credential', () => {
		expect(parseClaudeCredential('')).toBeNull();
		expect(parseClaudeCredential('{"kind":"other"}')).toBeNull();
	});
});

describe('parseAuthorizationInput', () => {
	test("Anthropic's code#state", () => {
		expect(parseAuthorizationInput(' abc#xyz ')).toEqual({ code: 'abc', state: 'xyz' });
	});

	test('the whole callback URL', () => {
		expect(parseAuthorizationInput('https://platform.claude.com/oauth/code/callback?code=abc&state=xyz')).toEqual({ code: 'abc', state: 'xyz' });
	});

	test('a query string', () => {
		expect(parseAuthorizationInput('code=abc&state=xyz')).toEqual({ code: 'abc', state: 'xyz' });
	});

	test('a bare code', () => {
		expect(parseAuthorizationInput('abc')).toEqual({ code: 'abc', state: null });
	});
});

describe('createClaudeAuthorization', () => {
	test('asks for the profile scope that reading usage limits needs, with PKCE', async () => {
		const { url, verifier } = await createClaudeAuthorization();
		const params = new URL(url).searchParams;
		expect(params.get('scope')).toContain('user:profile');
		expect(params.get('scope')).toContain('user:inference');
		expect(params.get('code_challenge_method')).toBe('S256');
		expect(params.get('state')).toBe(verifier);
		expect(params.get('code_challenge')).not.toBe(verifier);
	});
});
