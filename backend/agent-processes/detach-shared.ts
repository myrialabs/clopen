/**
 * What the `clopen-detach` command and the server agree on. Kept free of any
 * other import: the command loads it on every call and must start fast.
 */

/** The directory the server shares with the command: the command itself, `inbox/` and `logs/`. */
export const DETACH_DIR_ENV = 'CLOPEN_DETACH_DIR';

/** The command's name — and, with `.cmd`, its Windows form. */
export const DETACH_COMMAND = 'clopen-detach';

/** What the command tells the server about a process it started. */
export interface DetachRegistration {
	id: string;
	pid: number;
	/** The command as the AI wrote it, for people: "npm run dev". */
	command: string;
	cwd: string;
	/** Where its output goes when the command chose the file; null when the AI redirected it (the server looks that up). */
	logPath: string | null;
	/** Epoch ms when it was started. */
	startedAt: number;
}
