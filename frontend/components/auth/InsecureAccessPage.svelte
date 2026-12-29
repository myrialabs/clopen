<script lang="ts">
	// Shown instead of Clopen when the page is not a secure context — plain
	// http on an address other than this computer. Browsers switch off much of
	// what Clopen needs there (clipboard, notifications, camera and screen for
	// the preview, passkeys, even random ids), so instead of a half-working
	// app, this explains how to open it properly.
	const host = window.location.host;
</script>

<div class="fixed inset-0 z-[9999] p-safe bg-white dark:bg-slate-950 flex items-center justify-center overflow-y-auto">
	<div class="flex flex-col gap-5 px-5 py-8 max-w-lg w-full">
		<img src="/favicon.svg" alt="Clopen" class="w-14 h-14 rounded-2xl shadow-xl self-center" />

		<div class="text-center space-y-1.5">
			<h1 class="text-xl font-bold text-slate-900 dark:text-slate-100">Open Clopen over https</h1>
			<p class="text-sm text-slate-600 dark:text-slate-400">
				Clopen needs a secure address. <span class="font-mono">http://{host}</span> isn't one.
			</p>
		</div>

		<div class="space-y-3 text-sm text-slate-700 dark:text-slate-300">
			<div class="p-4 rounded-xl border border-slate-200 dark:border-slate-800">
				<div class="font-semibold text-slate-900 dark:text-slate-100 mb-1">Free https link</div>
				Start with <code class="font-mono font-semibold text-[0.92em] text-slate-800 dark:text-slate-100 bg-slate-200 dark:bg-slate-700 border border-slate-300 dark:border-slate-600 px-1.5 py-0.5 rounded">clopen --tunnel</code> (Docker: <code class="font-mono font-semibold text-[0.92em] text-slate-800 dark:text-slate-100 bg-slate-200 dark:bg-slate-700 border border-slate-300 dark:border-slate-600 px-1.5 py-0.5 rounded">CLOPEN_TUNNEL=1</code>) and open the address it prints.
			</div>
			<div class="p-4 rounded-xl border border-slate-200 dark:border-slate-800">
				<div class="font-semibold text-slate-900 dark:text-slate-100 mb-1">Your own domain</div>
				Dokploy, Coolify, Caddy or nginx add https for you.
			</div>
			<div class="p-4 rounded-xl border border-slate-200 dark:border-slate-800">
				<div class="font-semibold text-slate-900 dark:text-slate-100 mb-1">On the same computer</div>
				Open <span class="font-mono">http://localhost:{window.location.port || '9141'}</span> instead.
			</div>
		</div>
	</div>
</div>
