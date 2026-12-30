/**
 * What the strip above the app has to say, as data.
 *
 * Four things used to draw a strip of their own, and could pile up to four rows
 * of solid colour. Each only describes itself here now; `AppBanner` draws the
 * most urgent one, and the next takes its place when that is dealt with. A new
 * one is a function here, never another strip.
 */

import { formatBytes, diskStore, dismissDiskWarning } from '$frontend/stores/features/storage.svelte';
import { memoryReadinessStore } from '$frontend/stores/features/memory-readiness.svelte';
import { openSettingsModal } from '$frontend/stores/ui/settings-modal.svelte';
import { connectionState } from './connection.svelte';
import {
	updateState, dismissUpdate, checkForUpdate, openWhatsNew, releasesBetween, startUpdate, cancelUpdate,
	canRestartHere, chatsSummary
} from './update.svelte';
import ws from '$frontend/utils/ws';
import type { IconName } from '$shared/types/ui/icons';

export interface BannerAction {
	label: string;
	run: () => void;
	/** The one to press when in doubt. */
	primary?: boolean;
	disabled?: boolean;
}

export interface AppBannerContent {
	/** Which matter this is; the strip only moves when it changes. */
	id: string;
	/** The highest is shown. */
	urgency: number;
	tone: 'neutral' | 'success' | 'warning' | 'error';
	icon: IconName;
	spinning?: boolean;
	text: string;
	/** Said after the text where there is room for it. */
	detail?: string;
	/** 0–100. */
	progress?: number;
	actions?: BannerAction[];
	onDismiss?: () => void;
}

function connection(): AppBannerContent | null {
	const { status, reconnectAttempts, justReconnected } = connectionState;
	if (status === 'connected') {
		return justReconnected ? { id: 'connection', urgency: 100, tone: 'success', icon: 'lucide:wifi', text: 'Connected again' } : null;
	}
	const reconnecting = status === 'reconnecting';
	return {
		id: 'connection',
		urgency: 100,
		tone: reconnecting ? 'warning' : 'error',
		icon: reconnecting ? 'lucide:loader-circle' : 'lucide:wifi-off',
		spinning: reconnecting,
		text: reconnecting ? 'Reconnecting…' : 'Connection lost',
		detail: reconnecting && reconnectAttempts > 1 ? `attempt ${reconnectAttempts}` : undefined,
		actions: [{ label: 'Reconnect now', run: () => ws.reconnect(), primary: true }]
	};
}

function disk(): AppBannerContent | null {
	const { status, dismissedLevel } = diskStore;
	if (!status || status.level === 'ok') return null;
	if (dismissedLevel === status.level || (dismissedLevel === 'critical' && status.level === 'low')) return null;
	const critical = status.level === 'critical';
	return {
		id: 'disk',
		urgency: critical ? 80 : 40,
		tone: critical ? 'error' : 'warning',
		icon: 'lucide:hard-drive',
		text: critical ? 'Disk almost full' : 'Disk space is running low',
		detail: `${formatBytes(status.freeBytes)} free`,
		actions: [{ label: 'Free up space', run: () => openSettingsModal('storage'), primary: true }],
		onDismiss: dismissDiskWarning
	};
}

/**
 * Straight to the update when nothing is replying or running: it would not
 * wait, and the strip has no room for a warning. Otherwise (or when the restart
 * is left to the user) the dialog, which says what the update waits for, what
 * it stops, and how to finish.
 */
function finishUpdate(): void {
	const readiness = updateState.restartReadiness;
	if (canRestartHere(readiness) && !readiness?.activeChats && !readiness?.activeTerminals) void startUpdate();
	else openWhatsNew();
}

/** The same on every tab and device, because the update runs on the server (backend/update/run.ts). */
function update(now: number): AppBannerContent | null {
	const { run, requesting: disabled } = updateState;
	const details: BannerAction = { label: 'Details', run: openWhatsNew, disabled };
	const updateNow: BannerAction = { label: 'Update now', run: () => void startUpdate({ now: true }), primary: true, disabled };

	if (run.phase === 'countdown') {
		const seconds = updateState.countdownEndsAt ? Math.max(0, Math.ceil((updateState.countdownEndsAt - now) / 1000)) : 0;
		return {
			id: 'update', urgency: 90, tone: 'neutral', icon: 'lucide:timer',
			text: `Updating to v${run.toVersion} in ${seconds}s`,
			actions: [{ label: 'Not now', run: () => void cancelUpdate(), disabled }, updateNow]
		};
	}
	if (run.phase === 'failed') {
		return {
			id: 'update', urgency: 70, tone: 'error', icon: 'lucide:package-x',
			text: `The update to v${run.toVersion} didn't finish`,
			actions: [{ ...details, primary: true }]
		};
	}
	if (run.phase === 'waiting') {
		return {
			id: 'update', urgency: 60, tone: 'neutral', icon: 'lucide:loader-circle', spinning: true,
			text: `v${run.toVersion} is waiting`,
			detail: chatsSummary(run.activeChats),
			actions: [details, updateNow]
		};
	}
	if (updateState.pendingRestart) {
		return {
			id: 'update', urgency: 30, tone: 'success', icon: 'lucide:package-check',
			text: `v${updateState.latestVersion} is installed. Restart Clopen to finish`,
			actions: [{ label: canRestartHere(updateState.restartReadiness) ? 'Restart' : 'How to restart', run: finishUpdate, primary: true, disabled }]
		};
	}
	if (updateState.dismissed) return null;
	if (updateState.error) {
		const checking = updateState.errorType === 'check';
		return {
			id: 'update', urgency: 20, tone: 'error', icon: 'lucide:package-x',
			text: checking ? 'Could not check for updates' : updateState.error,
			actions: checking ? [{ label: 'Check again', run: () => void checkForUpdate(), primary: true, disabled }] : [],
			onDismiss: dismissUpdate
		};
	}
	if (!updateState.updateAvailable) return null;
	const { releaseNotes, currentVersion, latestVersion } = updateState;
	const behind = releaseNotes && currentVersion && latestVersion ? releasesBetween(releaseNotes, currentVersion, latestVersion).length : 0;
	return {
		id: 'update', urgency: 20, tone: 'neutral', icon: 'lucide:sparkles',
		text: `Clopen v${latestVersion} is available`,
		detail: `${behind > 1 ? `${behind} releases since` : 'you have'} v${currentVersion}`,
		actions: [
			{ label: "What's new", run: openWhatsNew, disabled },
			...(updateState.installBlocker ? [] : [{ label: 'Update', run: finishUpdate, primary: true, disabled }])
		],
		onDismiss: dismissUpdate
	};
}

/**
 * Memory works in the background, so a model that never downloaded looks just
 * like having nothing worth remembering. This is the only place that says it.
 * What is recorded meanwhile is not lost; only recall waits for the download.
 */
function memory(): AppBannerContent | null {
	const { readiness, showBanner, installing } = memoryReadinessStore;
	if (!showBanner || !readiness) return null;
	const { embedding } = readiness;
	const detail = readiness.canRecord && !readiness.canRecall ? 'new memories are still saved' : undefined;
	const onDismiss = () => memoryReadinessStore.dismiss();

	if (embedding.phase === 'downloading' || installing) {
		// Nothing to press while it downloads: the only useful thing is to wait.
		const progress = embedding.totalBytes > 0 ? Math.min(100, Math.round((embedding.receivedBytes / embedding.totalBytes) * 100)) : 0;
		return { id: 'memory', urgency: 10, tone: 'neutral', icon: 'lucide:loader-circle', spinning: true, text: `Preparing memory · ${progress}%`, detail, progress };
	}
	if (!embedding.ready) {
		const broken = embedding.failure === 'unpublished' || embedding.failure === 'corrupt';
		return {
			id: 'memory', urgency: 15, tone: broken ? 'error' : 'warning', icon: 'lucide:brain', detail, onDismiss,
			text:
				embedding.failure === 'unpublished' ? 'Memory is not available in this version'
				: embedding.failure === 'corrupt' ? 'The memory download is damaged'
				: embedding.phase === 'waiting' ? 'Could not download what memory needs'
				: 'Memory needs a one-time download',
			actions: [{ label: embedding.attempts > 0 ? 'Try again' : 'Download now', run: () => void memoryReadinessStore.install(), primary: true }]
		};
	}
	if (readiness.model.configured) return null;
	return {
		id: 'memory', urgency: 15, tone: 'warning', icon: 'lucide:brain', onDismiss,
		text: 'Memory has no model, so nothing is remembered',
		actions: [{ label: 'Choose a model', run: () => openSettingsModal('memory'), primary: true }]
	};
}

/** The most urgent one, if there is any. */
export function currentBanner(now: number): AppBannerContent | null {
	return [connection(), update(now), disk(), memory()]
		.filter((entry) => entry !== null)
		.reduce<AppBannerContent | null>((top, entry) => (!top || entry.urgency > top.urgency ? entry : top), null);
}
