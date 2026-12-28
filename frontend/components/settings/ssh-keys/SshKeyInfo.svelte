<script lang="ts">
	/** Fingerprints, public key and file paths of a key, one card each. */
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import { copyText } from '$frontend/utils/clipboard';
	import type { IconName } from '$shared/types/ui/icons';

	interface Props {
		fingerprintSha256: string;
		fingerprintMd5: string;
		publicKey: string;
		publicKeyPath: string | null;
		privateKeyPath?: string | null;
	}
	const { fingerprintSha256, fingerprintMd5, publicKey, publicKeyPath, privateKeyPath = null }: Props = $props();

	let copied = $state<string | null>(null);

	const cards = $derived(
		[
			{ id: 'sha256', title: 'SHA256 Fingerprint', icon: 'lucide:fingerprint-pattern', value: fingerprintSha256 },
			{ id: 'md5', title: 'MD5 Fingerprint', icon: 'lucide:fingerprint-pattern', value: fingerprintMd5 },
			{ id: 'public', title: 'Public Key', icon: 'lucide:key-round', value: publicKey },
			{ id: 'pub-path', title: 'Public Key Path', icon: 'lucide:file-key', value: publicKeyPath ?? '' },
			{ id: 'priv-path', title: 'Private Key Path', icon: 'lucide:file-lock', value: privateKeyPath ?? '' }
		].filter((card) => card.value) as { id: string; title: string; icon: IconName; value: string }[]
	);

	async function copy(id: string, value: string) {
		if (await copyText(value)) {
			copied = id;
			setTimeout(() => (copied = null), 1500);
		}
	}
</script>

<div class="space-y-2.5">
	{#each cards as card (card.id)}
		<section class="rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/50 overflow-hidden">
			<header class="flex items-center gap-2 px-3 py-2 border-b border-slate-200 dark:border-slate-700">
				<Icon name={card.icon} class="w-4 h-4 text-slate-500 dark:text-slate-400" />
				<span class="text-sm font-semibold text-slate-800 dark:text-slate-200">{card.title}</span>
				<button
					type="button"
					class="ml-auto p-1 rounded text-slate-400 hover:text-violet-600"
					title="Copy"
					aria-label="Copy"
					onclick={() => copy(card.id, card.value)}
				>
					<Icon name={copied === card.id ? 'lucide:check' : 'lucide:copy'} class="w-3.5 h-3.5" />
				</button>
			</header>
			<p class="m-0 px-3 py-2.5 text-xs font-mono break-all text-slate-700 dark:text-slate-300">{card.value}</p>
		</section>
	{/each}
</div>
