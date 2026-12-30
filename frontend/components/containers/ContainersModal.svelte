<!--
	Containers — what is running on this machine.

	Scoped to the machine Clopen runs on. A saved SSH host's containers live in
	the SSH Client, on the host they belong to, rather than behind a second host
	picker here — one place per machine, no ambiguity about which is canonical.
	The implementation underneath is shared: the same store, the same listing and
	the same pane serve both.
-->
<script lang="ts">
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import Modal from '$frontend/components/common/overlay/Modal.svelte';
	import ViewHeader from '$frontend/components/common/overlay/ViewHeader.svelte';
	import ContainersPane from './ContainersPane.svelte';
	import { LOCAL_CONTAINER_HOST } from '$shared/types/containers';

	interface Props {
		isOpen: boolean;
		onClose: () => void;
	}

	let { isOpen = $bindable(), onClose }: Props = $props();

	/**
	 * The pane mounts only after the open transition has finished. It starts a
	 * watch and can mount an xterm, and doing either in the same flush makes the
	 * modal jump into place instead of scaling in.
	 */
	let contentReady = $state(false);

	$effect(() => {
		if (!isOpen) contentReady = false;
	});
</script>

<Modal
	bind:isOpen
	{onClose}
	bare
	mobileFullscreen
	onOpened={() => (contentReady = true)}
	frame="page"
	className="bg-slate-50! dark:bg-slate-950!"
>
	{#snippet children()}
		<ViewHeader title="Containers" subtitle="On this machine" icon="lucide:container" />

		{#if contentReady}
			<ContainersPane hostId={LOCAL_CONTAINER_HOST} />
		{:else}
			<div class="flex-1 flex items-center justify-center">
				<Icon name="lucide:loader-circle" class="w-5 h-5 animate-spin text-slate-400" />
			</div>
		{/if}
	{/snippet}
</Modal>
