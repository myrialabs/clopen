import { describe, expect, test } from 'bun:test';
import { shortenDetachCommand } from './detach-command';

describe('shortenDetachCommand', () => {
	test('every form an engine calls it in reads as its name', () => {
		expect(shortenDetachCommand('~/.clopen/detach/clopen-detach npm run dev > /tmp/dev.log 2>&1')).toBe('clopen-detach npm run dev > /tmp/dev.log 2>&1');
		expect(shortenDetachCommand("cd web && '/Users/a b/.clopen/detach/clopen-detach' bun dev")).toBe('cd web && clopen-detach bun dev');
		expect(shortenDetachCommand('& "C:\\Users\\a\\.clopen\\detach\\clopen-detach.cmd" npm run dev')).toBe('clopen-detach npm run dev');
		expect(shortenDetachCommand("'/c/Users/a/.clopen/detach/clopen-detach' npm start")).toBe('clopen-detach npm start');
	});

	test('anything else is left alone', () => {
		expect(shortenDetachCommand('npm run dev & echo $!')).toBe('npm run dev & echo $!');
		expect(shortenDetachCommand('grep clopen-detachment notes.txt')).toBe('grep clopen-detachment notes.txt');
	});
});
