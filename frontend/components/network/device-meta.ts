/**
 * Badge label + icon for each inferred device kind, so the ARP table and LAN
 * discovery show the same wording for the same guess.
 */

import type { DeviceKind } from '$shared/types/network';
import type { IconName } from '$shared/types/ui/icons';

export const DEVICE_META: Record<DeviceKind, { label: string; icon: IconName }> = {
	phone: { label: 'phone', icon: 'lucide:smartphone' },
	tablet: { label: 'tablet', icon: 'lucide:tablet' },
	laptop: { label: 'laptop', icon: 'lucide:laptop' },
	desktop: { label: 'desktop', icon: 'lucide:monitor' },
	computer: { label: 'computer', icon: 'lucide:monitor' },
	tv: { label: 'tv', icon: 'lucide:tv' },
	console: { label: 'console', icon: 'lucide:gamepad-2' },
	printer: { label: 'printer', icon: 'lucide:printer' },
	router: { label: 'router', icon: 'lucide:router' },
	camera: { label: 'camera', icon: 'lucide:cctv' },
	watch: { label: 'watch', icon: 'lucide:watch' },
	speaker: { label: 'speaker', icon: 'lucide:speaker' },
	server: { label: 'server', icon: 'lucide:server' },
	iot: { label: 'IoT', icon: 'lucide:cpu' },
	unknown: { label: 'unknown', icon: 'lucide:circle-question-mark' }
};
