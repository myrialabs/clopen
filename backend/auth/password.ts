/**
 * The owner's password: argon2id through Bun.password, which also carries the
 * algorithm and its parameters inside the hash, so they can change later
 * without breaking passwords already set.
 */

export const MIN_PASSWORD_LENGTH = 8;
const MAX_PASSWORD_LENGTH = 1024;

/** Why a password cannot be used, in words for the person choosing it; null when it is fine. */
export function passwordProblem(password: string): string | null {
	if (password.length < MIN_PASSWORD_LENGTH) return `Use at least ${MIN_PASSWORD_LENGTH} characters`;
	if (password.length > MAX_PASSWORD_LENGTH) return 'That password is too long';
	if (!password.trim()) return 'The password cannot be only spaces';
	return null;
}

export function hashPassword(password: string): Promise<string> {
	return Bun.password.hash(password, { algorithm: 'argon2id' });
}

/** False for an empty hash (no password set) and for anything that does not verify. */
export async function verifyPassword(password: string, hash: string | null | undefined): Promise<boolean> {
	if (!hash || password.length > MAX_PASSWORD_LENGTH) return false;
	try {
		return await Bun.password.verify(password, hash);
	} catch {
		return false;
	}
}
