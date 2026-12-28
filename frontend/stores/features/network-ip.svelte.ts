/**
 * LAN IP check store — detect the local networks, scan the first one, list what
 * answered.
 *
 * The panel opens onto a list, not a blank prompt: `ensureStarted` asks the
 * backend which networks this machine is attached to and runs the first one.
 * A typed address, range or CIDR stays available for a segment the machine is
 * not on.
 *
 * Bounded twice: `parseIpSpec` caps the run at 256 addresses, and the server
 * probes a fixed number of them at a time. That is what makes the timeout here
 * a ceiling rather than a guess.
 */

import { debug } from '$shared/utils/logger';
import ws from '$frontend/utils/ws';
import type { LanDiscoveryProgress, LanIpScanReport, LanSegment } from '$shared/types/network';

interface NetworkIpState {
	/** As typed, or the detected CIDR being scanned. */
	spec: string;
	/** Networks this machine is attached to, physical first. */
	segments: LanSegment[];
	/** True once the first detect-and-scan has been started. */
	started: boolean;
	/** True while asking the backend which networks exist. */
	detecting: boolean;
	isRunning: boolean;
	progress: LanDiscoveryProgress | null;
	report: LanIpScanReport | null;
	error: string | null;
}

const state = $state<NetworkIpState>({
	spec: '',
	segments: [],
	started: false,
	detecting: false,
	isRunning: false,
	progress: null,
	report: null,
	error: null
});

/** 256 addresses at 48 concurrent 1s probes is ~10s in the worst case. */
const REQUEST_TIMEOUT_MS = 45000;

ws.on('network:ip-progress', (progress) => {
	if (!state.isRunning) return;
	state.progress = progress;
});

export const networkIpStore = {
	get spec(): string {
		return state.spec;
	},
	set spec(value: string) {
		state.spec = value;
	},
	get segments(): LanSegment[] {
		return state.segments;
	},
	get isBusy(): boolean {
		return state.detecting || state.isRunning;
	},
	get progress(): LanDiscoveryProgress | null {
		return state.progress;
	},
	get report(): LanIpScanReport | null {
		return state.report;
	},
	get error(): string | null {
		return state.error;
	},

	/** Detect local networks and scan one — once per session. */
	async ensureStarted(): Promise<void> {
		if (state.started) return;
		await networkIpStore.refresh();
	},

	/** Re-detect the attached networks and rescan the current one (or the first). */
	async refresh(): Promise<void> {
		if (state.detecting || state.isRunning) return;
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

		const first = state.segments[0];
		if (!first) {
			state.report = null;
			state.error = 'No LAN interface found. Enter an address, range or CIDR block';
			return;
		}
		const typed = state.spec.trim();
		const current = state.segments.find((segment) => segment.cidr === typed);
		state.spec = current?.cidr ?? first.cidr;
		await networkIpStore.run();
	},

	/** Scan one of the detected networks. */
	scan(cidr: string): void {
		if (state.detecting || state.isRunning) return;
		state.spec = cidr;
		void networkIpStore.run();
	},

	async run(): Promise<void> {
		const spec = state.spec.trim();
		if (!spec || state.detecting || state.isRunning) return;

		state.isRunning = true;
		state.error = null;
		state.progress = null;
		try {
			const response = (await ws.http(
				'network:check-ip',
				{ spec },
				REQUEST_TIMEOUT_MS
			)) as { report: LanIpScanReport | null; error: string | null };
			if (response?.report) state.report = response.report;
			state.error = response?.error ?? null;
		} catch (error) {
			debug.warn('network', 'IP check failed:', error);
			state.error = error instanceof Error ? error.message : String(error);
		} finally {
			state.isRunning = false;
			state.progress = null;
		}
	}
};
