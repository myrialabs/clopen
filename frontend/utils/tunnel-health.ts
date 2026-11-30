/**
 * What a tunnel's status dot and label say.
 *
 * Connected is not the same as working: cloudflared can hold its connections
 * to Cloudflare while the public URL no longer reaches it, so the server
 * checks the URL itself (tunnelkit's health check) and this turns the result
 * into words. A tunnel with no health yet falls back to its edge connections.
 */

export type TunnelHealthState = 'starting' | 'online' | 'reconnecting' | 'origin-down' | 'unreachable';

export interface TunnelHealthInfo {
	state: TunnelHealthState;
	since: string;
	detail?: string;
}

export type TunnelTone = 'ok' | 'busy' | 'bad' | 'off';

export interface TunnelStatusView {
	label: string;
	tone: TunnelTone;
	/** Longer explanation for a tooltip. */
	title: string;
}

export function tunnelStatus(
	tunnel: { health?: TunnelHealthInfo | null; connections?: number; type?: string } | null | undefined
): TunnelStatusView {
	if (!tunnel) return { label: 'Off', tone: 'off', title: 'Not running' };
	const health = tunnel.health;
	if (!health) {
		return (tunnel.connections ?? 0) > 0
			? { label: 'Online', tone: 'ok', title: 'Connected to Cloudflare' }
			: { label: 'Connecting…', tone: 'busy', title: 'Connecting to Cloudflare' };
	}
	switch (health.state) {
		case 'online':
			return { label: 'Online', tone: 'ok', title: 'The link works' };
		case 'starting':
			return { label: 'Starting…', tone: 'busy', title: 'Checking the link' };
		case 'reconnecting':
			return { label: 'Reconnecting…', tone: 'busy', title: health.detail ?? 'No connection to Cloudflare; retrying' };
		case 'origin-down':
			return { label: 'Not answering', tone: 'bad', title: health.detail ?? 'The service behind the tunnel does not answer' };
		case 'unreachable':
			return tunnel.type === 'quick'
				? { label: 'Getting a new link…', tone: 'busy', title: health.detail ?? 'This link stopped working; a new one is on its way' }
				: { label: 'Unreachable', tone: 'bad', title: health.detail ?? 'The address does not reach this tunnel' };
	}
}

export const TONE_DOT: Record<TunnelTone, string> = {
	ok: 'bg-green-500',
	busy: 'bg-amber-500',
	bad: 'bg-red-500',
	off: 'bg-slate-300 dark:bg-slate-600'
};

export const TONE_TEXT: Record<TunnelTone, string> = {
	ok: 'text-green-600 dark:text-green-400',
	busy: 'text-amber-600 dark:text-amber-400',
	bad: 'text-red-600 dark:text-red-400',
	off: 'text-slate-500'
};
