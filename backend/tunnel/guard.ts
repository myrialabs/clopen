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

import type { IngressInfo } from '@myrialabs/tunnelkit';
import { getAuthMode } from '$backend/settings/system-settings';
import { SERVER_ENV } from '$backend/utils/env';
import { tunnelKit, portFromService } from './tunnel-config';

export const SIGN_IN_REQUIRED_MESSAGE =
	'Turn on sign-in first (Settings → Sign-in & Devices).';

/** Ports that reach this Clopen: the server's, and in development Vite's in front of it. */
function clopenPorts(): number[] {
	return SERVER_ENV.isDevelopment ? [SERVER_ENV.PORT, SERVER_ENV.PORT_FRONTEND] : [SERVER_ENV.PORT];
}

export function isClopenPort(port: number): boolean {
	return clopenPorts().includes(port);
}

export function ingressReachesClopen(ingress: IngressInfo[]): boolean {
	return ingress.some((rule) => isClopenPort(portFromService(rule.service)));
}

/** Throws when sign-in is off — call before exposing Clopen to other devices. */
export function assertExposureAllowed(): void {
	if (getAuthMode() === 'none') throw new Error(SIGN_IN_REQUIRED_MESSAGE);
}

/** Whether a running tunnel points at Clopen itself. */
export function clopenTunnelRunning(): boolean {
	return tunnelKit.list().some((t) => (t.type === 'quick' ? isClopenPort(portFromService(t.service)) : ingressReachesClopen(t.ingress ?? [])));
}
