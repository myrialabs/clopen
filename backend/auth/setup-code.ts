/**
 * The setup code — proof that whoever creates the owner account can see this
 * server's output.
 *
 * A fresh Clopen reachable from a network belongs to whoever opens it first.
 * On a VPS that is a race with every scanner on the internet, and the prize is
 * a shell. So until the owner exists, a browser that is not on this machine
 * (backend/auth/access.ts) must type the code the server printed at startup —
 * in the terminal, `docker logs`, or the platform's log view. One on this
 * machine does not: the person at the keyboard already owns it.
 *
 * Kept in memory and printed again on every start, so there is nothing to
 * clean up and nothing to leak from disk.
 */

import { randomInt } from 'node:crypto';

/** Unambiguous characters only — no 0/O, 1/I/L — since people type it from a log. */
const ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';

let current: string | null = null;

function generate(): string {
	let code = '';
	for (let i = 0; i < 8; i++) code += ALPHABET[randomInt(ALPHABET.length)];
	return `${code.slice(0, 4)}-${code.slice(4)}`;
}

/** The code for this run, created on first use. */
export function getSetupCode(): string {
	current ??= generate();
	return current;
}

/** Case, spaces and dashes do not matter: people copy it out of logs. */
function normalize(code: string): string {
	return code.toUpperCase().replace(/[^0-9A-Z]/g, '');
}

export function isSetupCodeValid(candidate: string | undefined): boolean {
	if (!candidate || !current) return false;
	const a = normalize(candidate);
	const b = normalize(current);
	if (a.length !== b.length) return false;
	let diff = 0;
	for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
	return diff === 0;
}

/** Once the owner exists the code is spent. */
export function clearSetupCode(): void {
	current = null;
}
