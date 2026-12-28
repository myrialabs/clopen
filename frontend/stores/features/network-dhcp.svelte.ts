/**
 * DHCP & resolver store — what this machine learned from the local network.
 *
 * Loaded on open and refreshed on demand; leases and resolvers only change on
 * reconnect.
 */

import { debug } from '$shared/utils/logger';
import ws from '$frontend/utils/ws';
import type { DhcpResolverReport } from '$shared/types/network';

interface NetworkDhcpState {
	started: boolean;
	running: boolean;
	report: DhcpResolverReport | null;
	error: string | null;
}

const state = $state<NetworkDhcpState>({
	started: false,
	running: false,
	report: null,
	error: null
});

const REQUEST_TIMEOUT_MS = 12_000;

export const networkDhcpStore = {
	get running(): boolean {
		return state.running;
	},
	get report(): DhcpResolverReport | null {
		return state.report;
	},
	get error(): string | null {
		return state.error;
	},

	async ensureStarted(): Promise<void> {
		if (state.started) return;
		await networkDhcpStore.load();
	},

	async load(): Promise<void> {
		if (state.running) return;
		state.started = true;
		state.running = true;
		state.error = null;
		try {
			const response = (await ws.http('network:check-dhcp', undefined, REQUEST_TIMEOUT_MS)) as {
				report: DhcpResolverReport | null;
				error: string | null;
			};
			if (response?.report) state.report = response.report;
			state.error = response?.error ?? response?.report?.error ?? null;
		} catch (error) {
			debug.warn('network', 'DHCP lookup failed:', error);
			state.error = error instanceof Error ? error.message : String(error);
		} finally {
			state.running = false;
		}
	}
};
