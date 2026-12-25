<script lang="ts">
	/**
	 * Two-step sign-in: a code from an authenticator app after the password.
	 * The switch opens a dialog and only moves once the server agrees. Turning it
	 * on: QR code and a code to confirm, then the backup codes. Turning it off, or
	 * making new backup codes, asks for a code first.
	 */
	import { onMount } from 'svelte';
	import ws from '$frontend/utils/ws';
	import { addNotification } from '$frontend/stores/ui/notification.svelte';
	import { copyText } from '$frontend/utils/clipboard';
	import { debug } from '$shared/utils/logger';
	import Icon from '../../common/display/Icon.svelte';
	import TunnelQRCode from '../../tunnel/TunnelQRCode.svelte';
	import Modal from '$frontend/components/common/overlay/Modal.svelte';
	import AccessRow from './AccessRow.svelte';

	/** What the dialog shows; null: closed. */
	type Step = 'scan' | 'codes' | 'manage' | 'disable' | 'renew';

	let status = $state<{ enabled: boolean; enabledAt: string | null; backupCodesLeft: number } | null>(null);
	let step = $state<Step | null>(null);
	let setup = $state<{ secret: string; uri: string } | null>(null);
	let backupCodes = $state<string[]>([]);
	let code = $state('');
	let error = $state('');
	let busy = $state(false);

	const title = $derived(
		step === 'codes' ? 'Save your backup codes'
			: step === 'disable' ? 'Turn off two-step sign-in'
				: step === 'renew' ? 'New backup codes'
					: 'Two-step sign-in'
	);
	const groupedSecret = $derived(setup?.secret.match(/.{1,4}/g)?.join(' ') ?? '');

	async function load() {
		try {
			status = await ws.http('auth:two-factor-status', {});
		} catch (err) {
			debug.error('settings', 'Could not load two-step sign-in:', err);
		}
	}

	async function run(action: () => Promise<void>) {
		if (busy) return;
		busy = true;
		error = '';
		try {
			await action();
		} catch (err) {
			error = err instanceof Error ? err.message : 'That did not work';
		} finally {
			busy = false;
			code = '';
		}
	}

	function go(next: Step | null) {
		step = next;
		code = '';
		error = '';
	}

	function close() {
		setup = null;
		go(null);
	}

	/** Straight to the QR code: the dialog opens once there is one to show. */
	async function begin() {
		if (busy) return;
		busy = true;
		try {
			setup = await ws.http('auth:two-factor-begin', { account: window.location.hostname });
			go('scan');
		} catch (err) {
			addNotification({ type: 'error', title: 'Not turned on', message: err instanceof Error ? err.message : 'That did not work' });
		} finally {
			busy = false;
		}
	}

	const confirm = () => run(async () => {
		backupCodes = (await ws.http('auth:two-factor-enable', { code })).backupCodes;
		setup = null;
		step = 'codes';
		await load();
	});

	const disable = () => run(async () => {
		await ws.http('auth:two-factor-disable', { code });
		close();
		await load();
		addNotification({ type: 'success', title: 'Two-step sign-in is off', message: 'Your password alone signs you in again' });
	});

	const renew = () => run(async () => {
		backupCodes = (await ws.http('auth:two-factor-backup-codes', { code })).backupCodes;
		step = 'codes';
		await load();
	});

	function submit() {
		if (step === 'scan') void confirm();
		else if (step === 'disable') void disable();
		else if (step === 'renew') void renew();
	}

	// Six digits typed or pasted: no button needed. A backup code is longer, and submitted by hand.
	function onCodeInput() {
		if (/^\d{6}$/.test(code.replace(/\s/g, ''))) submit();
	}

	async function copyCodes() {
		if (await copyText(backupCodes.join('\n'))) {
			addNotification({ type: 'success', title: 'Copied', message: 'Backup codes copied to clipboard' });
		}
	}

	function downloadCodes() {
		const text = `Clopen backup codes (${window.location.hostname})\nEach works once, in place of a code from your app.\n\n${backupCodes.join('\n')}\n`;
		const url = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
		const link = document.createElement('a');
		link.href = url;
		link.download = 'clopen-backup-codes.txt';
		link.click();
		URL.revokeObjectURL(url);
	}

	function finish() {
		backupCodes = [];
		go(null);
	}

	onMount(load);

	const secondaryButton = 'flex-1 inline-flex items-center justify-center gap-2 py-2.5 px-4 bg-violet-500/10 border border-violet-500/20 dark:border-violet-500/25 rounded-lg text-violet-600 dark:text-violet-400 text-sm font-semibold transition-colors hover:bg-violet-500/20';
	const primaryButton = 'w-full py-2.5 px-4 rounded-lg bg-violet-600 hover:bg-violet-700 text-white text-sm font-semibold transition-colors disabled:opacity-50 disabled:cursor-not-allowed';
</script>

{#snippet codeForm(label: string, action: string)}
	<form class="space-y-3" onsubmit={(e) => { e.preventDefault(); submit(); }}>
		<label for="two-factor-code" class="block text-sm text-center text-slate-600 dark:text-slate-400">{label}</label>
		<input
			id="two-factor-code"
			type="text"
			inputmode={step === 'scan' ? 'numeric' : 'text'}
			autocomplete="one-time-code"
			spellcheck="false"
			maxlength={step === 'scan' ? 7 : 16}
			bind:value={code}
			oninput={onCodeInput}
			readonly={busy}
			placeholder="000000"
			class="w-full px-3 py-3 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 text-xl text-center font-mono tracking-widest focus:outline-none focus:ring-2 focus:ring-violet-500 read-only:opacity-50"
		/>
		{#if error}
			<p class="text-sm text-center text-red-500">{error}</p>
		{/if}
		<button type="submit" disabled={busy || !code.trim()} class={primaryButton}>{busy ? 'Checking...' : action}</button>
	</form>
{/snippet}

<AccessRow
	title="Two-step sign-in"
	hint="A code from your phone after the password"
	onopen={status ? () => (status?.enabled ? go('manage') : void begin()) : undefined}
	action={status?.enabled ? 'Manage' : undefined}
	checked={status?.enabled}
	{busy}
	ontoggle={() => (status?.enabled ? go('disable') : void begin())}
/>

<!-- The backup codes are shown once: that step closes only with its own button. -->
<Modal isOpen={step !== null} onClose={close} {title} size="sm" closable={step !== 'codes'} mobileFullscreen>
	{#if step === 'scan' && setup}
		<div class="space-y-4">
			<p class="text-sm text-center text-slate-600 dark:text-slate-400">
				Scan with an app like Google Authenticator or 1Password
			</p>
			<TunnelQRCode value={setup.uri} size={180} />
			{@render codeForm('Then enter the 6 digits it shows', 'Turn on')}
			<details class="text-xs text-center text-slate-500 dark:text-slate-400">
				<summary class="cursor-pointer list-none hover:underline">Can't scan?</summary>
				<p class="mt-2">
					<a href={setup.uri} class="text-violet-600 dark:text-violet-400 hover:underline">Open the app on this device</a>, or type this key into it:
				</p>
				<code class="block mt-1.5 font-mono text-slate-800 dark:text-slate-200 select-all">{groupedSecret}</code>
			</details>
		</div>
	{:else if step === 'codes'}
		<div class="space-y-4">
			<p class="text-sm text-slate-600 dark:text-slate-400">
				If you lose your phone, each of these signs you in once. They are shown only now.
			</p>
			<div class="grid grid-cols-2 gap-y-2 p-4 rounded-lg bg-slate-100 dark:bg-slate-950 font-mono text-sm text-center text-slate-800 dark:text-slate-200 select-all">
				{#each backupCodes as backupCode (backupCode)}
					<span>{backupCode}</span>
				{/each}
			</div>
			<div class="flex gap-2">
				<button type="button" onclick={copyCodes} class={secondaryButton}>
					<Icon name="lucide:copy" class="w-4 h-4" />
					Copy
				</button>
				<button type="button" onclick={downloadCodes} class={secondaryButton}>
					<Icon name="lucide:download" class="w-4 h-4" />
					Download
				</button>
			</div>
			<button type="button" onclick={finish} class={primaryButton}>I saved them</button>
		</div>
	{:else if step === 'manage' && status}
		<div class="space-y-4">
			<p class="text-sm text-slate-600 dark:text-slate-400">
				On. You have <span class="font-semibold {status.backupCodesLeft <= 2 ? 'text-amber-600 dark:text-amber-400' : 'text-slate-900 dark:text-slate-100'}">{status.backupCodesLeft} backup codes</span> left, for when you don't have your phone.
			</p>
			<div class="flex">
				<button type="button" onclick={() => go('renew')} class={secondaryButton}>Make new backup codes</button>
			</div>
		</div>
	{:else if step === 'disable'}
		{@render codeForm('Enter a code from your app, or a backup code', 'Turn off')}
	{:else if step === 'renew'}
		{@render codeForm('Enter a code from your app. Your old backup codes stop working.', 'Make new codes')}
	{/if}
</Modal>
