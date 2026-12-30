/**
 * The tools that are not panels, and whether any of them is doing something —
 * one list for the desktop's More Tools and the phone's ⋯ menu.
 */

import { tunnelStore } from '$frontend/stores/features/tunnel.svelte';
import { remoteAccessStore } from '$frontend/stores/features/remote-access.svelte';
import { dbClientStore } from '$frontend/stores/features/db-client.svelte';
import { sshClientStore } from '$frontend/stores/features/ssh-client.svelte';
import { portsStore } from '$frontend/stores/features/ports.svelte';
import { containersStore } from '$frontend/stores/features/containers.svelte';
import { mobileDevState } from '$frontend/stores/features/mobile-dev.svelte';
import {
	openContainersDialog,
	openDbClientDialog,
	openDeploymentsDialog,
	openMemoryDialog,
	openMobileDevDialog,
	openNotesDialog,
	openPortsDialog,
	openRemoteAccessDialog,
	openSshClientDialog,
	openTunnelDialog
} from '$frontend/stores/ui/quick-panels.svelte';
import type { IconName } from '$shared/types/ui/icons';

export interface ToolItem {
	label: string;
	description: string;
	icon: IconName;
	onClick: () => void;
	/** Live connections, shown as a badge. */
	count: number;
	accent: string;
	/** Something under here is running though there is nothing to count. */
	accentWhenActive?: boolean;
}

export interface ToolGroup {
	name: string;
	items: ToolItem[];
}

export const toolGroups = (): ToolGroup[] => [
	{
		name: 'Connections',
		items: [
			{
				label: 'Remote Access',
				description: 'Share a link to reach this Clopen',
				icon: 'lucide:radio',
				onClick: openRemoteAccessDialog,
				count: remoteAccessStore.activeConnections,
				accent: 'text-violet-600 dark:text-violet-400'
			},
			{
				label: 'Public Tunnel',
				description: 'Expose a local port via Cloudflare',
				icon: 'lucide:cloud-upload',
				onClick: openTunnelDialog,
				count: tunnelStore.activeDomainCount,
				accent: 'text-green-600 dark:text-green-400'
			},
			{
				label: 'DB Client',
				description: 'Connect to a database',
				icon: 'lucide:database',
				onClick: openDbClientDialog,
				count: dbClientStore.liveCount,
				accent: 'text-emerald-600 dark:text-emerald-400'
			},
			{
				label: 'SSH Client',
				description: 'Shell, files, and port forwarding',
				icon: 'lucide:server',
				onClick: openSshClientDialog,
				count: sshClientStore.liveCount,
				accent: 'text-sky-600 dark:text-sky-400'
			},
			{
				label: 'Ports',
				description: 'What is listening on this machine',
				icon: 'lucide:cable',
				onClick: openPortsDialog,
				// Counts ports born in a Clopen terminal, not every port on the box —
				// a machine's own listeners are a constant, not a sign of activity.
				count: portsStore.liveCount,
				accent: 'text-amber-600 dark:text-amber-400'
			},
			{
				label: 'Containers',
				description: 'Docker and Podman on this machine',
				icon: 'lucide:container',
				onClick: openContainersDialog,
				// Containers running here. Unlike ports, every one of these is
				// something someone chose to start, so all of them count.
				count: containersStore.liveCount,
				accent: 'text-blue-600 dark:text-blue-400'
			},
			{
				label: 'Mobile Dev',
				description: 'Run Flutter projects on Android emulators',
				icon: 'lucide:smartphone',
				onClick: openMobileDevDialog,
				count: 0,
				accent: 'text-violet-600 dark:text-violet-400',
				accentWhenActive: mobileDevState.emulatorRunning
			}
		]
	},
	{
		name: 'Workspace',
		items: [
			{
				label: 'Memory',
				description: 'What this workspace has learned',
				icon: 'lucide:brain',
				onClick: openMemoryDialog,
				// No live count: memory is not a connection you open, it just accrues.
				count: 0,
				accent: 'text-violet-600 dark:text-violet-400'
			},
			{
				label: 'Notes & Tasks',
				description: 'Notes with images, and a task board',
				icon: 'lucide:sticky-note',
				onClick: openNotesDialog,
				count: 0,
				accent: 'text-amber-600 dark:text-amber-400'
			},
			{
				label: 'Deployments',
				description: 'Builds, logs and what is live',
				icon: 'lucide:rocket',
				onClick: () => openDeploymentsDialog(),
				// No live count: a build is someone else's machine working, not a
				// connection this one holds, and a badge would blink for something
				// nobody here can act on.
				count: 0,
				accent: 'text-sky-600 dark:text-sky-400'
			}
		]
	}
];

/** Something under here is live: a dot on whatever opens the list. */
export const toolsActive = (): boolean =>
	toolGroups().some((group) => group.items.some((item) => item.count > 0 || item.accentWhenActive));
