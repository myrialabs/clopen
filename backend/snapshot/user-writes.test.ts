import { describe, it, expect } from 'bun:test';
import { splitOwnWrites } from './user-writes';

type Pair = [string, string] | undefined;
const run = (oldHash: string, newHash: string, ...writes: Array<[string, string]>): { turn: Pair; outside: Pair } => {
	const changes = { f: { oldHash, newHash } } as Record<string, { oldHash: string; newHash: string }>;
	const outside = splitOwnWrites(changes, new Map([['f', writes.map(([before, after]) => ({ before, after }))]]));
	return { turn: changes.f && [changes.f.oldHash, changes.f.newHash], outside: outside.f && [outside.f.oldHash, outside.f.newHash] };
};

describe('splitOwnWrites', () => {
	it('gives a file only the user wrote to the user', () => {
		expect(run('v0', 'u2', ['v0', 'u1'], ['u1', 'u2'])).toEqual({ turn: undefined, outside: ['v0', 'u2'] });
	});
	it('keeps what the turn wrote on top of the user\'s version', () => {
		expect(run('v0', 'ai', ['v0', 'u'])).toEqual({ turn: ['u', 'ai'], outside: ['v0', 'u'] });
	});
	it('ends the turn\'s part where the user took over', () => {
		expect(run('v0', 'u', ['ai', 'u'])).toEqual({ turn: ['v0', 'ai'], outside: ['ai', 'u'] });
	});
	it('leaves other files alone', () => {
		expect(run('v0', 'ai')).toEqual({ turn: ['v0', 'ai'], outside: undefined });
	});
});
