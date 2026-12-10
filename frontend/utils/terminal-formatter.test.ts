import { describe, expect, test } from 'bun:test';
import { cleanTerminalOutput, processAnsiCodes } from './terminal-formatter';

describe('processAnsiCodes', () => {
	test('a per-character truecolour banner stays flat and visible', () => {
		const banner = '\u001b[38;2;86;88;144m█\u001b[39m\u001b[38;2;89;86;140m╗\u001b[39m';
		const html = processAnsiCodes(banner);
		expect(html).toBe('<span style="color: rgb(86, 88, 144)">█</span><span style="color: rgb(89, 86, 140)">╗</span>');
		expect(html).not.toContain('opacity');
	});

	test('one span at a time, partial resets honoured', () => {
		expect(processAnsiCodes('\u001b[1;32mok\u001b[22m done\u001b[0m end')).toBe(
			'<span class="font-bold text-green-600 dark:text-green-400">ok</span><span class="text-green-600 dark:text-green-400"> done</span> end'
		);
		expect(processAnsiCodes('\u001b[2mdim\u001b[22mnormal')).toBe('<span class="opacity-60">dim</span>normal');
	});

	test('256-colour basics map to classes, backgrounds are ignored', () => {
		expect(processAnsiCodes('\u001b[38;5;1mred\u001b[48;5;200m!\u001b[m')).toBe(
			'<span class="text-red-600 dark:text-red-400">red</span><span class="text-red-600 dark:text-red-400">!</span>'
		);
	});

	test('escapes HTML', () => {
		expect(processAnsiCodes('<b>&</b>')).toBe('&lt;b&gt;&amp;&lt;/b&gt;');
	});
});

describe('cleanTerminalOutput', () => {
	test('drops cursor and screen control, keeps colours', () => {
		expect(cleanTerminalOutput('\u001bc\u001b[2J\u001b[H\u001b[?25l\u001b[32mready\u001b[39m')).toBe('\u001b[32mready\u001b[39m');
	});

	test('a carriage return rewrites the line', () => {
		expect(cleanTerminalOutput('10%\r50%\r100%\nnext\r\n')).toBe('100%\nnext\n');
	});
});
