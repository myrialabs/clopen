/**
 * Wi-Fi info store — the current wireless link as the OS reports it.
 *
 * Loaded once on open and refreshed on demand; the link changes rarely enough
 * that polling would only add noise.
 */

import { debug } from '$shared/utils/logger';
import ws from '$frontend/utils/ws';
import type { WifiReport } from '$shared/types/network';

interface NetworkWifiState {
	started: boolean;
	running: boolean;
	report: WifiReport | null;
	error: string | null;
}

const state = $state<NetworkWifiState>({
	started: false,
	running: false,
	report: null,
	error: null
});

const REQUEST_TIMEOUT_MS = 12_000;

export const networkWifiStore = {
	get running(): boolean {
		return state.running;
	},
	get report(): WifiReport | null {
		return state.report;
	},
	get error(): string | null {
		return state.error;
	},

	async ensureStarted(): Promise<void> {
		if (state.started) return;
		await networkWifiStore.load();
	},

	async load(): Promise<void> {
		if (state.running) return;
		state.started = true;
		state.running = true;
		state.error = null;
		try {
			const response = (await ws.http('network:check-wifi', undefined, REQUEST_TIMEOUT_MS)) as {
				report: WifiReport | null;
				error: string | null;
			};
			if (response?.report) state.report = response.report;
			state.error = response?.error ?? response?.report?.error ?? null;
		} catch (error) {
			debug.warn('network', 'Wi-Fi lookup failed:', error);
			state.error = error instanceof Error ? error.message : String(error);
		} finally {
			state.running = false;
		}
	}
};
