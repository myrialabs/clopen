/**
 * LAN discovery store — sweep the attached subnet and list what answered.
 *
 * Progress arrives over the socket while the sweep runs, so the panel can show
 * scanned/total/found instead of a blank spinner. Only the first sweep runs
 * automatically; another subnet is a click.
 */

import { debug } from '$shared/utils/logger';
import ws from '$frontend/utils/ws';
import type {
	LanDiscoveryProgress,
	LanDiscoveryReport,
	LanSegment
} from '$shared/types/network';

interface NetworkLanState {
	segments: LanSegment[];
	started: boolean;
	detecting: boolean;
	running: boolean;
	progress: LanDiscoveryProgress | null;
	report: LanDiscoveryReport | null;
	error: string | null;
}

const state = $state<NetworkLanState>({
	segments: [],
	started: false,
	detecting: false,
	running: false,
	progress: null,
	report: null,
	error: null
});

const REQUEST_TIMEOUT_MS = 90_000;

ws.on('network:lan-progress', (progress) => {
	if (!state.running) return;
	state.progress = progress;
});

export const networkLanStore = {
	get segments(): LanSegment[] {
		return state.segments;
	},
	get isBusy(): boolean {
		return state.detecting || state.running;
	},
	get progress(): LanDiscoveryProgress | null {
		return state.progress;
	},
	get report(): LanDiscoveryReport | null {
		return state.report;
	},
	get error(): string | null {
		return state.error;
	},

	async ensureStarted(): Promise<void> {
		if (state.started) return;
		await networkLanStore.refresh();
	},

	async refresh(): Promise<void> {
		if (state.detecting || state.running) return;
		state.started = true;
		state.detecting = true;
		state.error = null;
		try {
			const response = (await ws.http('network:detect-lan', undefined, 10000)) as {
				segments: LanSegment[] | null;
				error: string | null;
			};
			state.segments = response?.segments ?? [];
		} catch (error) {
			debug.warn('network', 'LAN detect failed:', error);
			state.error = error instanceof Error ? error.message : String(error);
			return;
		} finally {
			state.detecting = false;
		}
		const first = state.segments.find((entry) => entry.source === 'interface') ?? state.segments[0];
		if (!first) {
			state.error = 'No LAN interface to sweep';
			return;
		}
		await networkLanStore.run(first.cidr);
	},

	async run(cidr?: string): Promise<void> {
		if (state.detecting || state.running) return;
		state.running = true;
		state.error = null;
		state.progress = null;
		try {
			const response = (await ws.http(
				'network:discover-lan',
				cidr ? { cidr } : {},
				REQUEST_TIMEOUT_MS
			)) as { report: LanDiscoveryReport | null; error: string | null };
			if (response?.report) state.report = response.report;
			state.error = response?.error ?? response?.report?.error ?? null;
		} catch (error) {
			debug.warn('network', 'LAN discovery failed:', error);
			state.error = error instanceof Error ? error.message : String(error);
		} finally {
			state.running = false;
			state.progress = null;
		}
	}
};
