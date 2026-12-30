/**
 * Whether Chrome runs with its own sandbox — what stands between a web page
 * that breaks Chrome and this machine's files.
 *
 * It used to be off everywhere, because it cannot work everywhere: not as
 * root, not in most containers, and not on Linux distributions that deny
 * user namespaces. So it is on, except where it is known not to work, and a
 * Chrome that will not start with it is started once more without.
 */

import { debug } from '$shared/utils/logger';

const NO_SANDBOX = '--no-sandbox';

/** Set once a launch showed that only an unsandboxed Chrome works here. */
let unavailable = false;
/** Set once a sandboxed Chrome opened a page here. */
let proven = false;

const PROBE_TIMEOUT_MS = 10_000;

/** What this module needs of a launched browser. */
interface Launched {
	newPage(): Promise<{ evaluate(expression: string): Promise<unknown>; close(): Promise<void> }>;
	close(): Promise<void>;
}

/** On some machines Chrome starts with its sandbox and every tab then dies. */
async function opensPages(browser: Launched): Promise<boolean> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const answer = (async () => {
		const page = await browser.newPage();
		const works = (await page.evaluate('1 + 1')) === 2;
		await page.close();
		return works;
	})().catch(() => false);
	const late = new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), PROBE_TIMEOUT_MS); });
	return Promise.race([answer, late]).finally(() => clearTimeout(timer));
}

function knownNotToWork(): boolean {
	return process.env.CLOPEN_CONTAINER === '1' || (typeof process.getuid === 'function' && process.getuid() === 0);
}

/**
 * Launch Chrome through `launch`, which gets the arguments to add. An error
 * `isOther` recognises has nothing to do with the sandbox and is passed on.
 */
export async function launchSandboxed<T extends Launched>(launch: (args: string[]) => Promise<T>, isOther: (error: unknown) => boolean = () => false): Promise<T> {
	if (unavailable || knownNotToWork()) return launch([NO_SANDBOX]);
	try {
		const browser = await launch([]);
		if (proven || (await opensPages(browser))) {
			proven = true;
			return browser;
		}
		await browser.close().catch(() => {});
		throw new Error('it started, but could not open a page');
	} catch (error) {
		if (isOther(error)) throw error;
		// Chrome says so itself: known before the second launch, which may fail
		// for a reason of its own (the first one's profile lock) and be retried.
		if (/sandbox/i.test(error instanceof Error ? error.message : '')) unavailable = true;
		const browser = await launch([NO_SANDBOX]);
		unavailable = true;
		debug.warn('preview', '⚠️ Chrome only starts without its sandbox on this machine:', error instanceof Error ? error.message : error);
		return browser;
	}
}
