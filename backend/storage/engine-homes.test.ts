/**
 * "Tool downloads" removes caches only. The engine home doubled as every XDG
 * dir, so a tool's folder there can also hold installed Pythons, sign-ins and
 * config — none of which may go.
 */

import { describe, expect, it } from 'bun:test';
import { CACHE_ENTRIES } from './engine-homes';

const keep = (tool: string, entries: string[]) => entries.filter(entry => !CACHE_ENTRIES[tool](entry));

describe('CACHE_ENTRIES', () => {
	it('keeps uv’s Pythons, tools and credentials', () => {
		const entries = ['archive-v0', 'builds-v0', 'sdists-v9', 'wheels-v6', 'simple-v21', 'interpreter-v4', 'python', 'tools', 'credentials', 'bin'];
		expect(keep('uv', entries)).toEqual(['python', 'tools', 'credentials', 'bin']);
	});

	it('keeps the HuggingFace sign-in', () => {
		expect(keep('huggingface', ['hub', 'xet', 'token', 'stored_tokens'])).toEqual(['token', 'stored_tokens']);
	});

	it('keeps config files and project environments', () => {
		expect(keep('pip', ['http-v2', 'wheels', 'pip.conf'])).toEqual(['pip.conf']);
		expect(keep('pypoetry', ['cache', 'artifacts', 'virtualenvs', 'config.toml', 'auth.toml'])).toEqual(['virtualenvs', 'config.toml', 'auth.toml']);
		expect(keep('pnpm', ['store', 'metadata-v1.3', 'rc', 'global'])).toEqual(['rc', 'global']);
		expect(keep('yarn', ['v6', 'global'])).toEqual(['global']);
		expect(keep('fontconfig', ['abc-le64.cache-9', 'fonts.conf', 'conf.d'])).toEqual(['fonts.conf', 'conf.d']);
		expect(keep('ccache', ['0', 'ccache.conf'])).toEqual(['ccache.conf']);
		expect(keep('matplotlib', ['fontlist-v330.json', 'matplotlibrc'])).toEqual(['matplotlibrc']);
	});
});
