<script lang="ts">
	import Alert from '$frontend/components/common/feedback/Alert.svelte';
	import Dialog from '$frontend/components/common/overlay/Dialog.svelte';
	import CommandPalette from '$frontend/components/common/overlay/CommandPalette.svelte';
	import ProjectMoveDialog from '$frontend/components/workspace/ProjectMoveDialog.svelte';
	import ProjectGroupOverlays from '$frontend/components/workspace/ProjectGroupOverlays.svelte';
	import RestoreDialog from '$frontend/components/checkpoint/RestoreDialog.svelte';
	import { dialogStore, closeAlert, closeConfirm } from '$frontend/stores/ui/dialog.svelte';

	const alertState = $derived(dialogStore.alert);
	const confirmState = $derived(dialogStore.confirm);
</script>

<CommandPalette />

<ProjectMoveDialog />

<ProjectGroupOverlays />

<RestoreDialog />

<Alert
	isOpen={alertState.isOpen}
	title={alertState.options.title}
	message={alertState.options.message}
	type={alertState.options.type}
	onClose={closeAlert}
/>

<Dialog
	isOpen={confirmState.isOpen}
	title={confirmState.options.title}
	message={confirmState.options.message}
	type={confirmState.options.type}
	confirmText={confirmState.options.confirmText}
	cancelText={confirmState.options.cancelText}
	showCancel={true}
	onConfirm={() => closeConfirm(true)}
	onClose={() => closeConfirm(false)}
/>