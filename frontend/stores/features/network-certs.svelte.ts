/**
 * Certificate inspector store — expiry and chain for several targets in one
 * run. Targets are typed on separate lines or separated by commas; the report
 * keeps the last run until the next one replaces it.
 */

import { debug } from '$shared/utils/logger';
import ws from '$frontend/utils/ws';
import type { CertificatesReport } from '$shared/types/network';

interface NetworkCertsState {
	targets: string;
	running: boolean;
	report: CertificatesReport | null;
	error: string | null;
}

const state = $state<NetworkCertsState>({
	targets: '',
	running: false,
	report: null,
	error: null
});

const REQUEST_TIMEOUT_MS = 40_000;

export const networkCertsStore = {
	get targets(): string {
		return state.targets;
	},
	set targets(value: string) {
		state.targets = value;
	},
	get running(): boolean {
		return state.running;
	},
	get report(): CertificatesReport | null {
		return state.report;
	},
	get error(): string | null {
		return state.error;
	},

	async run(): Promise<void> {
		const targets = state.targets.trim();
		if (!targets || state.running) return;
		state.running = true;
		state.error = null;
		try {
			const response = (await ws.http(
				'network:check-certificates',
				{ targets },
				REQUEST_TIMEOUT_MS
			)) as { report: CertificatesReport | null; error: string | null };
			if (response?.report) state.report = response.report;
			state.error = response?.error ?? response?.report?.error ?? null;
		} catch (error) {
			debug.warn('network', 'Certificate check failed:', error);
			state.error = error instanceof Error ? error.message : String(error);
		} finally {
			state.running = false;
		}
	}
};
