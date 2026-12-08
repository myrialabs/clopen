import { afterEach, describe, expect, test } from 'bun:test';

import { describeError, isModuleNotFound, moduleSkewMessage, setModuleSkewHint } from './module-skew';

/** The error Bun throws for a lazy import whose file is not there. */
async function missingModuleError(): Promise<unknown> {
	try {
		await import(`./does-not-exist-${crypto.randomUUID()}`);
	} catch (error) {
		return error;
	}
	throw new Error('the import was expected to fail');
}

afterEach(() => setModuleSkewHint(null));

describe('isModuleNotFound', () => {
	// Not an Error before Bun 1.4, an Error subclass from 1.4 on (CI runs the
	// latest Bun): recognised either way, never by its message text.
	test("recognises Bun's ResolveMessage on any Bun version", async () => {
		expect(isModuleNotFound(await missingModuleError())).toBe(true);
	});

	test('recognises the Node-style code', () => {
		expect(isModuleNotFound(Object.assign(new Error('x'), { code: 'ERR_MODULE_NOT_FOUND' }))).toBe(true);
	});

	test('leaves every other error alone', () => {
		expect(isModuleNotFound(new Error('Cannot find module, said nobody'))).toBe(false);
		expect(isModuleNotFound('Cannot find module')).toBe(false);
		expect(isModuleNotFound(null)).toBe(false);
	});
});

describe('describeError', () => {
	test('explains a missing module as a pending restart while the files on disk changed', async () => {
		setModuleSkewHint(() => 'Restart Clopen to finish the update.');
		expect(describeError(await missingModuleError())).toBe('Restart Clopen to finish the update.');
	});

	test('keeps the original message when nothing changed on disk', async () => {
		setModuleSkewHint(() => null);
		const error = await missingModuleError();
		expect(moduleSkewMessage(error)).toBeNull();
		expect(describeError(error)).toContain('Cannot find module');
		expect(describeError(error)).not.toContain('ResolveMessage:');
	});

	test('never rewrites an ordinary error', () => {
		setModuleSkewHint(() => 'Restart Clopen to finish the update.');
		expect(describeError(new Error('Bad Request'))).toBe('Bad Request');
		expect(describeError({ message: 'plain object' })).toBe('plain object');
		expect(describeError('text')).toBe('text');
	});

	test('a hint that throws does not take the error report down with it', async () => {
		setModuleSkewHint(() => {
			throw new Error('disk unreadable');
		});
		expect(describeError(await missingModuleError())).toContain('Cannot find module');
	});
});
