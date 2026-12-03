<!--
  Hands a SQLite file on the server's disk to the DB Client, where its tables
  can be queried and edited — the preview only samples them.
-->
<script lang="ts">
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import { dbClientStore } from '$frontend/stores/features/db-client.svelte';
	import { openDbClientDialog } from '$frontend/stores/ui/quick-panels.svelte';
	import { showError } from '$frontend/stores/ui/notification.svelte';
	import { debug } from '$shared/utils/logger';

	interface Props {
		fileName: string;
		/** Absolute path on the server, which is what a SQLite connection opens. */
		filePath: string;
	}

	const { fileName, filePath }: Props = $props();

	let isOpening = $state(false);

	async function openInDbClient() {
		if (isOpening) return;
		isOpening = true;
		try {
			const connections = dbClientStore.connections.length > 0 ? dbClientStore.connections : await dbClientStore.list();
			const existing = connections.find((connection) => connection.driver === 'sqlite' && connection.database === filePath);
			const connection = existing ?? (await dbClientStore.create({ name: fileName, driver: 'sqlite', database: filePath }));
			dbClientStore.setActive(connection.id);
			openDbClientDialog();
		} catch (error) {
			debug.error('file', 'Failed to open the database in the DB Client:', error);
			showError("Couldn't open the database", error instanceof Error ? error.message : 'Try again from the DB Client.');
		} finally {
			isOpening = false;
		}
	}
</script>

<button
	type="button"
	class="inline-flex items-center gap-1.5 h-7 px-2.5 rounded-md bg-violet-600 hover:bg-violet-700 disabled:opacity-60 text-white text-xs font-medium transition-colors whitespace-nowrap"
	disabled={isOpening}
	onclick={openInDbClient}
>
	<Icon name="lucide:database" class="w-3.5 h-3.5" />
	Open in DB Client
</button>
