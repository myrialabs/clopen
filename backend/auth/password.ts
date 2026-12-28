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

/**
 * argon2id takes 64 MB per check on purpose. Sign-in is open to anyone, so
 * only a few run at once and only so many wait: a flood is turned away
 * instead of filling the server's memory.
 *
 * There are two queues, because a flood fills the one it is in. Visitors from
 * an address the owner has signed in from before (and this computer) have
 * their own, so strangers guessing do not keep the owner out.
 */
const MAX_WAITING = 20;

class Turns {
	private running = 0;
	private readonly waiting: Array<() => void> = [];

	constructor(private readonly maxRunning: number) {}

	async take<T>(work: () => Promise<T>): Promise<T> {
		if (this.running >= this.maxRunning) {
			if (this.waiting.length >= MAX_WAITING) throw new Error('Too many sign-ins at once. Try again in a moment.');
			// The one finishing hands its place over, so `running` stays as it is.
			await new Promise<void>((resolve) => this.waiting.push(resolve));
		} else {
			this.running++;
		}
		try {
			return await work();
		} finally {
			const next = this.waiting.shift();
			if (next) next();
			else this.running--;
		}
	}
}

const strangers = new Turns(2);
const known = new Turns(2);

/**
 * The limit per address (rate-limiter.ts) is only as good as the address, and
 * behind some proxies a visitor can make theirs up. So wrong passwords are
 * counted together as well, and past a number no person reaches each one
 * keeps its turn for a while. Slower, not locked: the right password is
 * accepted as soon as its turn comes.
 */
const WRONG_WINDOW_MS = 15 * 60_000;
const WRONG_BEFORE_SLOWING = 30;
const WRONG_DELAY_MS = 2_000;
let wrong: number[] = [];

async function slowDownGuessing(): Promise<void> {
	const now = Date.now();
	wrong = [...wrong.filter((at) => at > now - WRONG_WINDOW_MS), now].slice(-WRONG_BEFORE_SLOWING - 1);
	if (wrong.length > WRONG_BEFORE_SLOWING) await Bun.sleep(WRONG_DELAY_MS);
}

/**
 * False for an empty hash (no password set) and for anything that does not
 * verify. `fromKnown`: asked from an address the owner has used before.
 */
export async function verifyPassword(password: string, hash: string | null | undefined, fromKnown = false): Promise<boolean> {
	if (!hash || password.length > MAX_PASSWORD_LENGTH) return false;
	return (fromKnown ? known : strangers).take(async () => {
		const right = await Bun.password.verify(password, hash).catch(() => false);
		if (!right) await slowDownGuessing();
		return right;
	});
}
