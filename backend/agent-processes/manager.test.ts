/**
 * End to end on the machine running the tests: `clopen-detach` called by its
 * full path as engines are told, the process surviving the shell's whole
 * process group being killed — how an engine cleans up — then claimed for the
 * chat whose command ran it, its output read and the process stopped.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { detachDir, detachGuidance, installDetach } from './launcher';
import { agentProcesses } from './manager';
import { plan } from './detach';

const project = mkdtempSync(join(tmpdir(), 'clopen-detach-'));
const PORT_SLEEP = 'sleep 97';

beforeAll(() => installDetach());

/** The full path, quoted for sh — how the guidance tells an engine to call it. */
const detach = () => `'${join(detachDir(), 'clopen-detach')}'`;

afterAll(() => {
	Bun.spawnSync(['pkill', '-f', `^${PORT_SLEEP}$`]);
	rmSync(project, { recursive: true, force: true });
});

describe('clopen-detach command line', () => {
	test('separate arguments run as given; one with spaces is a command line', () => {
		if (process.platform === 'win32') return;
		expect(plan(['npm', 'run', 'dev'])).toEqual({ command: 'npm run dev', file: 'npm', args: ['run', 'dev'], shell: false });
		expect(plan(['cd web && npm run dev'])).toEqual({ command: 'cd web && npm run dev', file: 'cd web && npm run dev', args: [], shell: true });
	});
});

describe('guidance', () => {
	test('names the command by its full path, never by PATH', () => {
		expect(detachGuidance()).toContain('clopen-detach');
		if (process.platform !== 'win32') expect(detachGuidance()).toMatch(/(~|\/)\S*\/detach\/clopen-detach npm run dev/);
	});
});

describe.skipIf(process.platform === 'win32')('clopen-detach (live)', () => {
	test('outlives the killed process group, is claimed by its chat, read and stopped', async () => {
		const command = `${detach()} ${PORT_SLEEP} > out.log 2>&1`;
		agentProcesses.toolStarted({ chatSessionId: 'chat-kr', projectId: 'p-kr', projectPath: project, toolUseId: 'tool-kr', command });

		// The shell leads its own group, as engines run their commands; killing
		// that group is what Codex and Copilot do when their run ends.
		const shell = Bun.spawn(['/bin/sh', '-c', `${command}; sleep 30`], { cwd: project, env: process.env, stdout: 'ignore', stderr: 'pipe', detached: true });
		await Bun.sleep(1_500);
		process.kill(-shell.pid, 'SIGKILL');
		await shell.exited;
		agentProcesses.toolEnded('tool-kr');

		let found = agentProcesses.list('p-kr');
		for (let i = 0; i < 40 && found.length === 0; i++) {
			await Bun.sleep(100);
			found = agentProcesses.list('p-kr');
		}
		expect(found).toHaveLength(1);
		expect(found[0]).toMatchObject({ chatSessionId: 'chat-kr', title: PORT_SLEEP, toolUseId: 'tool-kr', origin: 'kept', status: 'running', canReadOutput: true, canStop: true });
		expect(Bun.spawnSync(['pgrep', '-f', `^${PORT_SLEEP}$`]).exitCode).toBe(0);

		// Any chat of the project may read it; another project may not.
		expect(await agentProcesses.readOutput('p-kr', found[0].id)).toEqual({ output: '', truncated: false });
		expect(await agentProcesses.readOutput('another-project', found[0].id)).toBeNull();
		expect(await agentProcesses.stop('another-project', found[0].id)).toBe(false);

		expect(await agentProcesses.stop('p-kr', found[0].id)).toBe(true);
		expect(agentProcesses.list('p-kr')[0].status).toBe('stopped');
		expect(Bun.spawnSync(['pgrep', '-f', `^${PORT_SLEEP}$`]).exitCode).not.toBe(0);
	}, 30_000);

	test('one typed outside any chat command is not claimed by the chat command that follows', async () => {
		await Bun.spawn(['/bin/sh', '-c', `${detach()} tail -f /dev/null`], { cwd: project, env: process.env, stdout: 'ignore', stderr: 'ignore' }).exited;
		agentProcesses.toolStarted({ chatSessionId: 'chat-kr', projectId: 'p-kr', projectPath: project, toolUseId: 'tool-other', command: `${detach()} sleep 95` });
		agentProcesses.toolEnded('tool-other');
		await Bun.sleep(300);
		expect(agentProcesses.list('p-kr').some((p) => p.title.startsWith('tail'))).toBe(false);
		Bun.spawnSync(['pkill', '-f', '^tail -f /dev/null$']);
	});

	test("an engine's report arriving after the command already ran (Codex) still claims it", async () => {
		const command = `${detach()} sleep 94`;
		await Bun.spawn(['/bin/sh', '-c', command], { cwd: project, env: process.env, stdout: 'ignore', stderr: 'ignore' }).exited;
		await Bun.sleep(50);
		agentProcesses.toolStarted({ chatSessionId: 'chat-late', projectId: 'p-late', projectPath: project, toolUseId: 'tool-late', command });
		agentProcesses.toolEnded('tool-late');
		let found = agentProcesses.list('p-late');
		for (let i = 0; i < 40 && found.length === 0; i++) {
			await Bun.sleep(100);
			found = agentProcesses.list('p-late');
		}
		expect(found.map((p) => [p.title, p.toolUseId, p.status])).toEqual([['sleep 94', 'tool-late', 'running']]);
		Bun.spawnSync(['pkill', '-f', '^sleep 94$']);
	});

	test('how it ended: a failing command is failed, a clean exit finished', async () => {
		const run = async (toolUseId: string, script: string) => {
			const command = `${detach()} "${script}" > ${toolUseId}.log 2>&1`;
			agentProcesses.toolStarted({ chatSessionId: 'chat-end', projectId: 'p-end', projectPath: project, toolUseId, command });
			await Bun.spawn(['/bin/sh', '-c', command], { cwd: project, env: process.env, stdout: 'ignore', stderr: 'ignore' }).exited;
			agentProcesses.toolEnded(toolUseId);
		};
		// One that cannot bind its port and gives up, like a second dev server.
		await run('tool-fail', 'sleep 1; echo eaddrinuse >&2; exit 3');
		await run('tool-ok', 'sleep 1; exit 0');

		const status = (title: string) => agentProcesses.list('p-end').find((p) => p.title.includes(title))?.status;
		for (let i = 0; i < 100 && (status('exit 3') === 'running' || status('exit 0') === 'running' || !status('exit 3')); i++) {
			await Bun.sleep(100);
		}
		expect(status('exit 3')).toBe('failed');
		expect(status('exit 0')).toBe('completed');
	}, 30_000);

	test('the prompt names what runs in the project, and a plain kill of its pid ends all it started', async () => {
		// Like `make dev`: a command whose real servers are grandchildren.
		const command = `${detach()} "sleep 91 & sleep 92; wait" > prompt.log 2>&1`;
		agentProcesses.toolStarted({ chatSessionId: 'chat-a', projectId: 'p-prompt', projectPath: project, toolUseId: 'tool-prompt', command });
		await Bun.spawn(['/bin/sh', '-c', command], { cwd: project, env: process.env, stdout: 'ignore', stderr: 'ignore' }).exited;
		agentProcesses.toolEnded('tool-prompt');
		let found = agentProcesses.list('p-prompt');
		for (let i = 0; i < 40 && found.length === 0; i++) {
			await Bun.sleep(100);
			found = agentProcesses.list('p-prompt');
		}
		const pid = Number(found[0].id.split(':')[1]);

		const mine = agentProcesses.promptLines('p-prompt', 'chat-a');
		expect(mine[0]).toContain('Already running in this project');
		expect(mine[1]).toMatch(new RegExp(`^- sleep 91 & sleep 92; wait — pid ${pid}, output .*prompt\\.log, started just now$`));
		expect(agentProcesses.promptLines('p-prompt', 'chat-b')[1]).toEndWith('(from another chat)');
		expect(agentProcesses.promptLines('p-elsewhere', 'chat-a')).toEqual([]);

		// What the prompt tells an engine to do to restart it.
		process.kill(pid, 'SIGTERM');
		for (let i = 0; i < 40 && Bun.spawnSync(['pgrep', '-f', '^sleep 9[12]$']).exitCode === 0; i++) await Bun.sleep(100);
		expect(Bun.spawnSync(['pgrep', '-f', '^sleep 9[12]$']).exitCode).not.toBe(0);

		// Stopped on purpose — not a failure, and not listed as one for the engine.
		for (let i = 0; i < 80 && agentProcesses.list('p-prompt')[0].status === 'running'; i++) await Bun.sleep(100);
		expect(agentProcesses.list('p-prompt')[0].status).toBe('stopped');
		expect(agentProcesses.promptLines('p-prompt', 'chat-a')).toEqual([]);
	}, 30_000);
});
