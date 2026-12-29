import { describe, expect, it } from 'bun:test';
import { isEngineSetupError, isInstallError } from './engine-setup-errors';

describe('engine setup errors', () => {
	it('tells a missing engine from a missing account', () => {
		const install = 'Agent "codex" is not installed. Open Settings → Agents → Install to install it before using this agent.';
		const account = 'No account connected. Add one in Settings → Agents → Codex.';
		expect(isInstallError(install)).toBe(true);
		expect(isInstallError(account)).toBe(false);
		expect(isEngineSetupError(account)).toBe(true);
	});

	it('still knows the page names in older chats', () => {
		expect(isEngineSetupError('Re-authenticate in Settings → Engines → Codex.')).toBe(true);
		expect(isInstallError('Open Settings → Stack to install it before using this engine.')).toBe(true);
	});

	it('leaves other errors alone', () => {
		expect(isEngineSetupError('Request timed out')).toBe(false);
		expect(isEngineSetupError(undefined)).toBe(false);
	});
});
