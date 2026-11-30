/**
 * A tunnel to Clopen itself needs sign-in.
 *
 * No Login means "this computer only" (backend/auth/access.ts): nothing that
 * arrives through a tunnel or a proxy is ever let in without signing in. So a
 * tunnel to Clopen's own port while sign-in is off would be a public address
 * that only ever shows a locked door. Rather than let someone set that up and
 * wonder why their phone cannot get in, every way of exposing Clopen —
 * Remote Access, a quick/remote/local tunnel to its port — refuses until
 * sign-in is on, and sign-in cannot be turned off while such a tunnel runs.
 *
 * Tunnels to other ports (a project's dev server) are not affected.
 */

import { getAuthMode } from '$backend/settings/system-settings';
import { tunnelKit, isClopenTunnel } from './tunnel-config';

export { isClopenPort, ingressReachesClopen } from './tunnel-config';

export const SIGN_IN_REQUIRED_MESSAGE =
	'Turn on sign-in first (Settings → Sign-in & Devices).';

/** Throws when sign-in is off — call before exposing Clopen to other devices. */
export function assertExposureAllowed(): void {
	if (getAuthMode() === 'none') throw new Error(SIGN_IN_REQUIRED_MESSAGE);
}

/** Whether a running tunnel points at Clopen itself. */
export function clopenTunnelRunning(): boolean {
	return tunnelKit.list().some(isClopenTunnel);
}
