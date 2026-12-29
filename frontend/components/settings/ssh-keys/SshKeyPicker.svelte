<script lang="ts">
	/**
	 * Choose a key from Settings → Git → SSH Keys, or make a new one on the spot.
	 * Used by Git identities (push and signing key) and the SSH Client host form.
	 */
	import { onMount } from 'svelte';
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import { sshKeysStore } from '$frontend/stores/features/ssh-keys.svelte';
	import { openGitSettings } from '$frontend/stores/ui/settings-modal.svelte';
	import { copyText } from '$frontend/utils/clipboard';

	interface Props {
		value: string | null;
		/** Name for a key generated from here. */
		newKeyLabel?: string;
		/** Label of the empty choice; omit to require a key. */
		noneLabel?: string;
		/** Show the public key of the chosen key, with Copy. */
		showPublicKey?: boolean;
		/** Link to Settings → Git → SSH Keys; off when already inside Settings. */
		manageLink?: boolean;
		id?: string;
		compact?: boolean;
	}

	let {
		value = $bindable(),
		newKeyLabel = 'New key',
		noneLabel,
		showPublicKey = true,
		manageLink = true,
		id,
		compact = false
	}: Props = $props();

	let generating = $state(false);
	let error = $state('');
	let copied = $state(false);

	const keys = $derived(sshKeysStore.keys);
	const selected = $derived(keys.find((key) => key.id === value) ?? null);

	async function generate() {
		error = '';
		generating = true;
		try {
			let label = newKeyLabel;
			for (let n = 2; keys.some((key) => key.label === label); n++) label = `${newKeyLabel} (${n})`;
			const key = await sshKeysStore.generate({ label, type: 'ed25519' });
			value = key.id;
		} catch (err) {
			error = err instanceof Error ? err.message : 'Could not create a key';
		} finally {
			generating = false;
		}
	}

	async function copy(text: string) {
		if (await copyText(text)) {
			copied = true;
			setTimeout(() => (copied = false), 1500);
		}
	}

	onMount(() => {
		void sshKeysStore.refresh();
	});

	const fieldClass = $derived(compact
		? 'flex-1 min-w-0 px-2.5 py-1.5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-md text-sm text-slate-900 dark:text-slate-100'
		: 'flex-1 min-w-0 px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100');
</script>

<div class="flex flex-col gap-1.5">
	<div class="flex items-center gap-2">
		<select {id} bind:value class={fieldClass}>
			{#if noneLabel !== undefined}
				<option value={null}>{noneLabel}</option>
			{:else if !value}
				<option value={null} disabled>Choose a key…</option>
			{/if}
			{#each keys as key (key.id)}
				<option value={key.id}>{key.label} · {key.typeLabel}</option>
			{/each}
		</select>
		<button
			type="button"
			class="inline-flex shrink-0 items-center gap-1 px-2.5 py-1.5 text-xs font-semibold rounded-md border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50"
			onclick={generate}
			disabled={generating}
			aria-label="Create a new ED25519 key"
		>
			<Icon name={generating ? 'lucide:loader-circle' : 'lucide:plus'} class="w-3.5 h-3.5 {generating ? 'animate-spin' : ''}" />
			New key
		</button>
	</div>

	{#if showPublicKey && selected?.publicKey}
		<div class="flex items-start gap-2">
			<code class="flex-1 min-w-0 text-sm break-all bg-slate-100 dark:bg-slate-800 rounded p-2 text-slate-700 dark:text-slate-300">
				{selected.publicKey}
			</code>
			<button
				type="button"
				class="shrink-0 p-1.5 rounded-md text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"
				title="Copy public key"
				aria-label="Copy public key"
				onclick={() => copy(selected.publicKey)}
			>
				<Icon name={copied ? 'lucide:check' : 'lucide:copy'} class="w-4 h-4" />
			</button>
		</div>
	{/if}

	{#if error}
		<p class="m-0 text-xs text-rose-600 dark:text-rose-400">{error}</p>
	{/if}

	{#if manageLink}
		<button
			type="button"
			class="self-start text-xs text-violet-600 dark:text-violet-400 hover:underline"
			onclick={() => openGitSettings('ssh-keys')}
		>
			Manage keys, add them to GitHub…
		</button>
	{/if}
</div>
