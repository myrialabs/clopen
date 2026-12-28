/**
 * Traceroute store — one bounded run against a typed host.
 *
 * The result is the path this machine's packets took right now, so it is kept
 * only for the current target and replaced on the next run.
 */

import { debug } from '$shared/utils/logger';
import ws from '$frontend/utils/ws';
import type { TracerouteReport } from '$shared/types/network';

interface NetworkTracerouteState {
	target: string;
	running: boolean;
	report: TracerouteReport | null;
	error: string | null;
}

const state = $state<NetworkTracerouteState>({
	target: '',
	running: false,
	report: null,
	error: null
});

/** The backend caps the command at 30s. */
const REQUEST_TIMEOUT_MS = 40_000;

export const networkTracerouteStore = {
	get target(): string {
		return state.target;
	},
	set target(value: string) {
		state.target = value;
	},
	get running(): boolean {
		return state.running;
	},
	get report(): TracerouteReport | null {
		return state.report;
	},
	get error(): string | null {
		return state.error;
	},

	async run(): Promise<void> {
		const target = state.target.trim();
		if (!target || state.running) return;
		state.running = true;
		state.error = null;
		try {
			const response = (await ws.http(
				'network:check-traceroute',
				{ target },
				REQUEST_TIMEOUT_MS
			)) as { report: TracerouteReport | null; error: string | null };
			if (response?.report) state.report = response.report;
			state.error = response?.error ?? response?.report?.error ?? null;
		} catch (error) {
			debug.warn('network', 'Traceroute failed:', error);
			state.error = error instanceof Error ? error.message : String(error);
		} finally {
			state.running = false;
		}
	}
};
