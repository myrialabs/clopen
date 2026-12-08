/**
 * A module that cannot be found because Clopen's files changed under the
 * running server.
 *
 * Much of the server is loaded on first use (`await import()`): engine
 * adapters, and whatever a route only needs now and then. Those imports read
 * the files on disk at that moment. Once a newer version is installed over a
 * server that keeps running, they read the new files — which may import a
 * module the old process cannot resolve, or expect code it does not have. Bun
 * then throws a `ResolveMessage` ("Cannot find module …"), and that raw text
 * used to reach the user wherever the import happened to be.
 *
 * Rather than guard every lazy import, the two places errors leave the server
 * (the WebSocket router's replies and a chat turn's error) ask this module to
 * describe them. When the files on disk are not the ones running, a
 * resolution failure is explained as what it is — an update waiting for a
 * restart — so a lazy import added tomorrow is covered without remembering to.
 *
 * The server registers how to tell (backend/update/run.ts); until it does,
 * nothing is rewritten.
 */

type SkewHint = () => string | null;

let hint: SkewHint | null = null;

/** Registered by the server: the sentence to show while the files on disk are not the running version, else null. */
export function setModuleSkewHint(fn: SkewHint | null): void {
	hint = fn;
}

/**
 * Whether `error` is a failure to find a module: Bun's `ResolveMessage` — not
 * an `Error` before Bun 1.4, so `instanceof Error` checks miss it there — or
 * anything carrying Node's code, which Bun sets as well.
 */
export function isModuleNotFound(error: unknown): boolean {
	if (!error || typeof error !== 'object') return false;
	const resolveMessage = (globalThis as { ResolveMessage?: abstract new (...args: never[]) => unknown }).ResolveMessage;
	if (resolveMessage && error instanceof resolveMessage) return true;
	return (error as { code?: unknown }).code === 'ERR_MODULE_NOT_FOUND';
}

/** The update explanation for `error`, when it is a missing module and the files on disk changed; else null. */
export function moduleSkewMessage(error: unknown): string | null {
	if (!hint || !isModuleNotFound(error)) return null;
	try {
		return hint();
	} catch {
		return null;
	}
}

/** `error` as a sentence for the user: the update explanation when it applies, else its message. */
export function describeError(error: unknown): string {
	const skew = moduleSkewMessage(error);
	if (skew) return skew;
	if (error instanceof Error) return error.message;
	if (error && typeof error === 'object' && typeof (error as { message?: unknown }).message === 'string') {
		return (error as { message: string }).message;
	}
	return String(error);
}
