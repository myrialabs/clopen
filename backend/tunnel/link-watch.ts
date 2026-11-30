/**
 * Clopen's own public link, watched.
 *
 * A quick tunnel's hostname can be withdrawn by Cloudflare at any time, and
 * cloudflared says nothing about it: the link just stops working. TunnelKit's
 * health check notices, and after a while replaces the tunnel with a new one
 * (tunnel-config.ts) — a new URL nobody knows yet. So when that happens to the
 * tunnel that reaches Clopen itself, the new link goes where the owner will see
 * it without the old one:
 *
 * - the server's output and `server.json`, for `clopen status` / `clopen logs`;
 * - a push notification to the owner's devices;
 * - every linked chat app (Telegram…), which reaches the phone regardless.
 *
 * Open tabs learn it from `tunnel:status-changed` like any other tunnel change.
 */

import type { TunnelHealth } from '@myrialabs/tunnelkit';
import { readRuntimeInfo, updateRuntimeInfo } from '$shared/utils/runtime-info';
import { SERVER_ENV } from '$backend/utils/env';
import { getOwner, needsSetup } from '$backend/auth/auth-service';
import { getSetupCode } from '$backend/auth/setup-code';
import { sendPushToUser } from '$backend/push/sender';
import { notifyLinkedChats } from '$backend/chat-apps';
import { debug } from '$shared/utils/logger';
import { tunnelKit, isClopenTunnel } from './tunnel-config';

/** Plain words for a state other than online, as the server log says them. */
const STATE_WORDS: Record<TunnelHealth['state'], string> = {
	starting: 'starting',
	online: 'working',
	reconnecting: 'reconnecting — no connection to Cloudflare',
	'origin-down': 'not reaching Clopen',
	unreachable: 'not working — Cloudflare no longer routes it'
};

function isClopensTunnel(id: string): boolean {
	const tunnel = tunnelKit.list().find((t) => t.id === id);
	return Boolean(tunnel && isClopenTunnel(tunnel));
}

async function announceNewLink(previousUrl: string, publicUrl: string): Promise<void> {
	// Keep `clopen status` right — only for the address it was showing.
	const info = readRuntimeInfo(SERVER_ENV.DATA_DIR);
	if (info?.publicUrl === previousUrl || info?.tunnelRequested) updateRuntimeInfo(SERVER_ENV.DATA_DIR, { publicUrl });

	console.log(`🌍 Clopen's link changed — the old one stopped working: ${publicUrl}`);
	if (needsSetup()) {
		console.log(`   Set up Clopen: ${publicUrl}/#setup/${getSetupCode()}`);
		return;
	}

	const owner = getOwner();
	if (owner) {
		await sendPushToUser(owner.id, {
			title: 'Clopen has a new link',
			body: `The old link stopped working. Open ${publicUrl.replace(/^https:\/\//, '')}`,
			tag: 'clopen-link',
			url: publicUrl
		}).catch((error) => debug.warn('tunnel', 'Could not push the new link:', error));
	}
	await notifyLinkedChats(`🔗 Clopen has a new link — the old one stopped working:\n${publicUrl}`)
		.catch((error) => debug.warn('tunnel', 'Could not send the new link to chat apps:', error));
}

let watching = false;

/** Start watching. Once per process, after the tunnels of the previous run were adopted. */
export function watchClopenTunnel(): void {
	if (watching) return;
	watching = true;

	tunnelKit.on('recovered', ({ id, previousUrl, publicUrl }) => {
		if (!isClopensTunnel(id)) return;
		void announceNewLink(previousUrl, publicUrl);
	});

	// The server log is where someone looking at a dead link checks first.
	tunnelKit.on('health', ({ id, health, previous }) => {
		if (health.state === previous.state || !isClopensTunnel(id)) return;
		if (health.state === 'online' && previous.state === 'starting') return;
		const line = `🌍 Clopen's link is ${STATE_WORDS[health.state]}${health.detail ? ` (${health.detail})` : ''}`;
		if (health.state === 'online') console.log(line);
		else console.warn(line);
	});
}
