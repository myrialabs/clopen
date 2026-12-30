/**
 * Getting back in, and getting in the first time — both told through the
 * server's output, because that is the one thing every way of running Clopen
 * can show: a terminal, `docker logs`, journalctl, a platform's log view.
 *
 * - **Setup**: while there is no owner, the setup code (setup-code.ts) is
 *   printed at startup, for a browser that is not on this machine to type.
 * - **Recovery**: `clopen recover`, or `CLOPEN_RECOVERY` set in the
 *   environment for a start, signs every device out and prints a one-time link
 *   that signs one browser in to choose a new password. A platform with no
 *   shell can still do the second. Each value of `CLOPEN_RECOVERY` is used
 *   once: one left in place does not sign everyone out again on every restart.
 */

import { needsSetup, createRecoveryCode } from './auth-service';
import { getSetupCode } from './setup-code';
import { hashToken } from './tokens';
import { getAuthMode, readSystemSetting, writeSystemSettings } from '$backend/settings/system-settings';

/** Where to point people: the configured public URL, and this machine's own address. */
export function serverOrigins(port: number): string[] {
	const origins = [`http://localhost:${port}`];
	const configured = readSystemSetting((s) => (typeof s.publicBaseUrl === 'string' && s.publicBaseUrl.trim() ? s.publicBaseUrl.trim().replace(/\/+$/, '') : undefined), null);
	if (configured) origins.unshift(configured);
	return origins;
}

export function recoveryLines(code: string, expiresAt: string, port: number): string[] {
	const minutes = Math.max(1, Math.round((new Date(expiresAt).getTime() - Date.now()) / 60000));
	return [
		`🔓 Recovery link — works once, for the next ${minutes} minutes. Every device has been signed out.`,
		...serverOrigins(port).map((origin) => `   ${origin}/#recover/${code}`),
		`   From another device, open your usual Clopen address followed by /#recover/${code}`,
		'   It signs that browser in and asks for a new password. Two-step sign-in and the',
		'   allowed addresses were turned off; turn them on again in Settings → Sign-in & Devices.'
	];
}

/** Recovery with sign-in off: there is no password to lose — this machine gets straight in. */
export function noLoginLines(port: number): string[] {
	return [
		`ℹ️  Sign-in is off, so there is nothing to recover: open http://localhost:${port} on the computer Clopen runs on.`,
		'   To use Clopen from other devices, turn sign-in on there (Settings → Sign-in & Devices → With Login).'
	];
}

/** The startup notice for a fresh install: the setup code and where to use it. */
export function setupLines(port: number): string[] {
	return [
		`🔑 Setup code: ${getSetupCode()}`,
		`   Open Clopen in your browser to set it up. On this computer (http://localhost:${port}) no code is needed;`,
		'   from anywhere else, enter this code when asked.'
	];
}

/**
 * What to print once the server listens: the setup code before setup, and a
 * recovery link when `CLOPEN_RECOVERY` holds a value not used before.
 */
export function startupNotices(port: number): string[] {
	if (needsSetup()) return setupLines(port);

	const value = process.env.CLOPEN_RECOVERY?.trim();
	if (!value) return [];
	const fingerprint = hashToken(`clopen-recovery:${value}`);
	if (readSystemSetting((s) => (typeof s.recoveryUsed === 'string' ? s.recoveryUsed : undefined), null) === fingerprint) {
		return ['ℹ️  CLOPEN_RECOVERY is still set, and was already used. Remove it from the environment.'];
	}
	writeSystemSettings({ recoveryUsed: fingerprint });
	if (getAuthMode() === 'none') return noLoginLines(port);
	const { deviceCode, expiresAt } = createRecoveryCode();
	return [...recoveryLines(deviceCode, expiresAt, port), '   Remove CLOPEN_RECOVERY from the environment now.'];
}

/**
 * `clopen --tunnel` / `CLOPEN_TUNNEL=1`: a public https address for a server
 * nobody can open over https yet — a fresh VPS with no domain. Clopen only
 * opens over https or on localhost (frontend InsecureAccessPage), so without
 * this the first visit would have nowhere to go. Prints the address, and on a
 * fresh install the setup link with the code already in it.
 */
/** `clopen --tunnel` / `CLOPEN_TUNNEL=1` is set. */
export function tunnelRequested(): boolean {
	const value = process.env.CLOPEN_TUNNEL?.trim().toLowerCase();
	return Boolean(value) && value !== '0' && value !== 'false' && value !== 'no';
}

export async function startRequestedTunnel(port: number, start: () => Promise<{ origin: string; source: string }>): Promise<string[]> {
	if (!tunnelRequested()) return [];
	try {
		const found = await start();
		const url = found.origin.replace(/\/+$/, '');
		const lines = [`🌍 Public https address: ${url}`];
		if (needsSetup()) lines.push(`   Set up Clopen: ${url}/#setup/${getSetupCode()}`);
		if (found.source === 'tunnel') {
			lines.push('   This address is temporary: it changes when Clopen is stopped. For a permanent one, use a domain (see the deploy guide).');
		}
		return lines;
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		return [`❌ Could not open a public https address: ${reason}`, `   Clopen is still running on port ${port}.`];
	}
}
