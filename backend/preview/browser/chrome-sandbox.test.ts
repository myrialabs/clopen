import { beforeEach, describe, expect, test } from 'bun:test';

const canSandbox = process.getuid?.() !== 0 && process.env.CLOPEN_CONTAINER !== '1';

/** A browser that says what it was launched with, and whether its tabs work. */
function browser(args: string[], tabs = true) {
	const state = { args, closed: false };
	return {
		state,
		newPage: async () => ({ evaluate: async () => { if (!tabs) throw new Error('Target closed'); return 2; }, close: async () => {} }),
		close: async () => { state.closed = true; }
	};
}

describe.if(canSandbox)('launchSandboxed', () => {
	let launchSandboxed: typeof import('./chrome-sandbox').launchSandboxed;
	let run = 0;
	// What it learned about this machine is kept per process: a fresh copy each time.
	beforeEach(async () => { ({ launchSandboxed } = await import(`./chrome-sandbox?run=${run++}`)); });

	test('keeps the sandbox where it works', async () => {
		expect((await launchSandboxed(async (args) => browser(args))).state.args).toEqual([]);
	});

	test('passes on an error that has nothing to do with it, and keeps trying with it', async () => {
		const busy = new Error('profile in use');
		await expect(launchSandboxed(async () => { throw busy; }, (error) => error === busy)).rejects.toBe(busy);
		await expect(launchSandboxed(async () => { throw new Error('no Chrome'); })).rejects.toThrow('no Chrome');
		expect((await launchSandboxed(async (args) => browser(args))).state.args).toEqual([]);
	});

	test('goes without when Chrome refuses to start, and remembers', async () => {
		const refuses = async (args: string[]) => { if (!args.length) throw new Error('No usable sandbox'); return browser(args); };
		expect((await launchSandboxed(refuses)).state.args).toEqual(['--no-sandbox']);
		expect((await launchSandboxed(async (args) => browser(args))).state.args).toEqual(['--no-sandbox']);
	});

	test('remembers a refusal even when the second launch fails for another reason', async () => {
		await expect(launchSandboxed(async (args) => { throw new Error(args.length ? 'profile in use' : 'No usable sandbox'); })).rejects.toThrow('profile in use');
		expect((await launchSandboxed(async (args) => browser(args))).state.args).toEqual(['--no-sandbox']);
	});

	test('goes without when it starts but its tabs die, closing that one', async () => {
		const launched: ReturnType<typeof browser>[] = [];
		const result = await launchSandboxed(async (args) => { const one = browser(args, args.length > 0); launched.push(one); return one; });
		expect(result.state.args).toEqual(['--no-sandbox']);
		expect(launched[0].state.closed).toBe(true);
	});
});
