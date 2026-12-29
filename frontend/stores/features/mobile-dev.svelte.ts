import type { MobileFlutterCommandAction, MobileFlutterRunStatus } from '$shared/types/mobile-dev';
import { registerDock, requestWorkspaceSave } from '$frontend/stores/ui/project-workspace.svelte';

interface MobileDevProjectTarget {
	projectId: string | null;
	folderPath: string;
	avdName: string;
	runArguments: string;
	makeTarget: string;
}

interface MobileDevState {
	emulatorRunning: boolean;
	emulatorReady: boolean;
	flutterRunSessionId: string | null;
	flutterRunAction: MobileFlutterCommandAction | null;
	flutterRunStatus: MobileFlutterRunStatus | null;
	flutterRunDockOpen: boolean;
	flutterRunOutputOpen: boolean;
	flutterRunOutputMode: 'run' | 'logcat';
	projectTarget: MobileDevProjectTarget;
}

export const mobileDevState = $state<MobileDevState>({
	emulatorRunning: false,
	emulatorReady: false,
	flutterRunSessionId: null,
	flutterRunAction: null,
	flutterRunStatus: null,
	flutterRunDockOpen: false,
	flutterRunOutputOpen: false,
	flutterRunOutputMode: 'run',
	projectTarget: {
		projectId: null,
		folderPath: '',
		avdName: '',
		runArguments: '',
		makeTarget: ''
	}
});

export function setMobileDevProjectTarget(
	projectId: string | null,
	folderPath = '',
	avdName = mobileDevState.projectTarget.avdName,
	runArguments = mobileDevState.projectTarget.runArguments,
	makeTarget = mobileDevState.projectTarget.makeTarget
): void {
	mobileDevState.projectTarget = {
		projectId,
		folderPath,
		avdName,
		runArguments,
		makeTarget
	};
	requestWorkspaceSave();
}

registerDock({
	id: 'mobile-dev',
	snapshot: () => ({ ...mobileDevState.projectTarget }),
	restore(slice) {
		if (!slice || typeof slice !== 'object') {
			mobileDevState.projectTarget = {
				projectId: null,
				folderPath: '',
				avdName: '',
				runArguments: '',
				makeTarget: ''
			};
			return;
		}
		const value = slice as Partial<MobileDevProjectTarget>;
		mobileDevState.projectTarget = {
			projectId: typeof value.projectId === 'string' ? value.projectId : null,
			folderPath: typeof value.folderPath === 'string' ? value.folderPath : '',
			avdName: typeof value.avdName === 'string' ? value.avdName : '',
			runArguments: typeof value.runArguments === 'string' ? value.runArguments : '',
			makeTarget: typeof value.makeTarget === 'string' ? value.makeTarget : ''
		};
	},
	clear: () => {
		mobileDevState.projectTarget = {
			projectId: null,
			folderPath: '',
			avdName: '',
			runArguments: '',
			makeTarget: ''
		};
	}
});
