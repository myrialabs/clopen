<script lang="ts">
	import { modelStore } from '$frontend/stores/features/models.svelte';
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import { ENGINES, getModelTags } from '$shared/constants/engines';
	import type { EngineType, EngineModel } from '$shared/types/unified';
	import { formatProvider, formatTokens } from '$frontend/utils/format';
	import { focusEngineSection, openSettingsModal } from '$frontend/stores/ui/settings-modal.svelte';
	import { settings, setReasoningDefault } from '$frontend/stores/features/settings.svelte';

	interface Props {
		engine: EngineType;
		model: string;
		onEngineChange: (engine: EngineType) => void;
		onModelChange: (modelId: string) => void;
	}

	const { engine, model, onEngineChange, onModelChange }: Props = $props();

	// The engine whose catalog/readiness is shown. Selecting an engine only
	// PREVIEWS it (fetches its models); the choice is committed via onEngineChange
	// ONLY once the engine is ready, so picking a not-ready engine (not installed
	// or not signed in) never replaces your currently selected model.
	// Seed from the prop, then re-sync via the $effect below (intentional).
	// svelte-ignore state_referenced_locally
	let displayEngine = $state(engine);
	$effect(() => { displayEngine = engine; });

	let searchQuery = $state('');
	let collapsedProviders = $state<Set<string>>(new Set());

	const engineMeta = $derived(ENGINES.find(e => e.type === displayEngine));
	const engineError = $derived(modelStore.getError(displayEngine));

	// Models for the selected engine, filtered by search
	const filteredModels = $derived.by(() => {
		const models = modelStore.getByEngine(displayEngine);
		if (!searchQuery.trim()) return models;
		const q = searchQuery.toLowerCase();
		return models.filter(m =>
			m.engine.model.name.toLowerCase().includes(q) ||
			m.engine.model.id.toLowerCase().includes(q) ||
			m.engine.provider.toLowerCase().includes(q)
		);
	});

	// Group models by provider
	const groupedModels = $derived.by(() => {
		const groups = new Map<string, EngineModel[]>();
		for (const m of filteredModels) {
			const key = m.engine.provider;
			if (!groups.has(key)) groups.set(key, []);
			groups.get(key)!.push(m);
		}
		return groups;
	});

	// Fetch models when the previewed engine changes
	$effect(() => {
		modelStore.fetchModels(displayEngine);
	});

	// Sync accordion state when search or models change
	$effect(() => {
		if (searchQuery.trim()) {
			collapsedProviders = new Set();
		} else if (groupedModels.size > 0) {
			syncAccordionState();
		}
	});

	function syncAccordionState() {
		const allProviders = [...groupedModels.keys()];
		let selectedProvider: string | null = null;
		for (const [provider, models] of groupedModels) {
			if (models.some(m => m.engine.model.id === model)) {
				selectedProvider = provider;
				break;
			}
		}
		const collapsed = new Set(allProviders);
		if (selectedProvider) collapsed.delete(selectedProvider);
		collapsedProviders = collapsed;
	}

	function toggleProvider(provider: string) {
		const next = new Set(collapsedProviders);
		if (next.has(provider)) next.delete(provider);
		else next.add(provider);
		collapsedProviders = next;
	}

	async function handleEngineChange(engineType: EngineType) {
		searchQuery = '';
		displayEngine = engineType;

		await modelStore.fetchModels(engineType);

		// Not ready (not installed / not signed in) → keep it a preview only; do
		// NOT commit, so the previously selected model stays active.
		if (modelStore.getError(engineType)) return;

		onEngineChange(engineType);
		syncAccordionState();
	}

</script>

<!-- Engine Selection -->
<div class="mb-6">
	<label class="block text-sm font-semibold text-slate-700 dark:text-slate-300 mb-2">Engine</label>
	<div class="grid grid-cols-2 sm:grid-cols-3 gap-2.5">
		{#each ENGINES as eng (eng.type)}
			{@const isActive = displayEngine === eng.type}
			<button
				type="button"
				class="flex items-center gap-2.5 p-3 overflow-hidden border-2 rounded-xl text-left cursor-pointer transition-all duration-200
					{isActive
					? 'border-violet-600 bg-gradient-to-br from-violet-500/10 to-purple-500/5 dark:from-violet-500/12 dark:to-purple-500/8'
					: 'border-slate-200 dark:border-slate-800 bg-slate-100/80 dark:bg-slate-800/80 hover:border-violet-500/20 dark:hover:border-violet-500/35'}"
				onclick={() => handleEngineChange(eng.type)}
			>
				<div class="shrink-0">
					<div class="flex dark:hidden items-center justify-center w-5 h-5">{@html eng.icon.light}</div>
					<div class="hidden dark:flex items-center justify-center w-5 h-5">{@html eng.icon.dark}</div>
				</div>
				<div class="flex-1 min-w-0">
					<div class="font-bold text-sm text-slate-900 dark:text-slate-100 truncate">{eng.name}</div>
					<div class="text-xs text-slate-500 dark:text-slate-400 mt-0.5 truncate">{eng.description}</div>
				</div>
				{#if isActive}
					<div class="flex items-center justify-center w-5 h-5 bg-gradient-to-br from-violet-600 to-purple-600 rounded-full text-white ml-auto flex-shrink-0">
						<svg viewBox="0 0 24 24" fill="none" class="w-3 h-3" aria-hidden="true">
							<path d="M5 13l4 4L19 7" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" />
						</svg>
					</div>
				{/if}
			</button>
		{/each}
	</div>
</div>

<!-- Model Selection -->
<div>
	<div class="mb-1.5">
		<label class="text-sm font-semibold text-slate-700 dark:text-slate-300">Model</label>
	</div>
	<p class="text-sm text-slate-600 dark:text-slate-500 mb-3">
		Select the model for the {engineMeta?.name || 'selected'} engine
	</p>

	<!-- Search -->
	<div class="relative mb-3">
		<svg viewBox="0 0 24 24" fill="none" class="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400 pointer-events-none" aria-hidden="true">
			<circle cx="11" cy="11" r="7" stroke="currentColor" stroke-width="2" />
			<path d="M21 21l-4.35-4.35" stroke="currentColor" stroke-width="2" stroke-linecap="round" />
		</svg>
		<input
			type="text"
			bind:value={searchQuery}
			placeholder="Search models..."
			class="w-full pl-9 pr-3 py-2 text-sm bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg outline-none focus:ring-2 focus:ring-violet-500/20 focus:border-violet-600 transition-colors text-slate-900 dark:text-slate-100 placeholder-slate-400"
		/>
	</div>

	<!-- Model List -->
	<div class="flex flex-col gap-1.5">
		{#if modelStore.loading}
			<!-- Loading skeleton -->
			<div class="border border-slate-200/80 dark:border-slate-700/50 rounded-lg overflow-hidden">
				<div class="bg-white/80 dark:bg-slate-800/40 px-3 py-3 flex items-center gap-3">
					<div class="w-4 h-4 rounded-full bg-slate-200 dark:bg-slate-700 animate-pulse"></div>
					<div class="h-3.5 w-32 rounded bg-slate-200 dark:bg-slate-700 animate-pulse"></div>
				</div>
				<div class="px-4 py-2.5 space-y-2.5">
					{#each Array(3) as _}
						<div class="flex items-center gap-3 py-2">
							<div class="w-4 h-4 rounded-full bg-slate-200/80 dark:bg-slate-700/60 animate-pulse"></div>
							<div class="flex-1 space-y-1.5">
								<div class="h-3.5 w-40 rounded bg-slate-200/80 dark:bg-slate-700/60 animate-pulse"></div>
								<div class="flex gap-1.5">
									<div class="h-3 w-14 rounded bg-slate-200/60 dark:bg-slate-700/40 animate-pulse"></div>
									<div class="h-3 w-12 rounded bg-slate-200/60 dark:bg-slate-700/40 animate-pulse"></div>
								</div>
							</div>
						</div>
					{/each}
				</div>
			</div>
		{:else if filteredModels.length === 0}
			{#if searchQuery}
				<div class="py-4 text-sm text-slate-500 text-center">
					No models matching your search.
				</div>
			{:else if engineError}
				<div class="flex items-start gap-3 p-4 rounded-lg border border-amber-300/60 dark:border-amber-500/30 bg-amber-50 dark:bg-amber-500/10">
					<svg viewBox="0 0 24 24" fill="none" class="w-5 h-5 text-amber-600 dark:text-amber-400 flex-shrink-0 mt-0.5" aria-hidden="true">
						<path d="M12 9v4M12 17h.01M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />
					</svg>
					<div class="flex-1 min-w-0">
						<p class="text-sm text-amber-900 dark:text-amber-100">
							{engineError}
						</p>
						<div class="mt-2.5 flex flex-wrap items-center gap-2">
							<button
								type="button"
								class="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-md border border-amber-600/50 text-amber-700 dark:text-amber-300 hover:bg-amber-600/10 cursor-pointer transition-colors"
								onclick={() => void modelStore.refreshModels(displayEngine)}
							>
								<Icon name="lucide:refresh-cw" class="w-3.5 h-3.5" />
								Retry
							</button>
							{#if engineError && engineError.includes('Settings → Stack')}
								<button
									type="button"
									class="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-md bg-amber-600 hover:bg-amber-700 text-white cursor-pointer transition-colors"
									onclick={() => openSettingsModal('stack')}
								>
									Open Stack
								</button>
							{:else}
								<button
									type="button"
									class="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-md bg-amber-600 hover:bg-amber-700 text-white cursor-pointer transition-colors"
									onclick={() => focusEngineSection(engine)}
								>
									Configure {engineMeta?.name ?? 'engine'}
								</button>
							{/if}
						</div>
					</div>
				</div>
			{:else}
				<div class="py-4 text-sm text-slate-500 text-center">
					No models available for this engine.
				</div>
			{/if}
		{:else}
			{#each [...groupedModels.entries()] as [provider, providerModels] (provider)}
				{@const isCollapsed = collapsedProviders.has(provider)}
				{@const hasSelectedModel = providerModels.some(m => m.engine.model.id === model)}
				<div class="border border-slate-200/80 dark:border-slate-700/50 rounded-lg overflow-hidden">
					<!-- Accordion header -->
					<button
						type="button"
						class="flex items-center gap-2.5 w-full px-3 py-2.5 text-left cursor-pointer transition-colors
							bg-white/80 dark:bg-slate-800/40 hover:bg-white dark:hover:bg-slate-800/60"
						onclick={() => toggleProvider(provider)}
					>
						<svg viewBox="0 0 24 24" fill="none"
							class="w-4 h-4 text-slate-400 transition-transform duration-200 flex-shrink-0
								{isCollapsed ? '' : 'rotate-90'}"
							aria-hidden="true">
							<path d="M9 18l6-6-6-6" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />
						</svg>
						<span class="text-sm font-semibold text-slate-800 dark:text-slate-200">
							{formatProvider(provider)}
						</span>
						<span class="text-xs text-slate-400 dark:text-slate-500">
							{providerModels.length} {providerModels.length === 1 ? 'model' : 'models'}
						</span>
						{#if hasSelectedModel}
							<div class="w-1.5 h-1.5 rounded-full bg-violet-500 ml-auto flex-shrink-0"></div>
						{/if}
					</button>

					<!-- Accordion body -->
					{#if !isCollapsed}
						<div class="flex flex-col bg-white/40 dark:bg-slate-800/20">
							{#each providerModels as mdl (mdl.engine.model.id)}
								{@const isSelected = model === mdl.engine.model.id}
								{@const reasoningControl = mdl.capabilities.reasoningControl}
								<button
									type="button"
									class="flex items-start gap-3 px-3 py-2.5 text-left cursor-pointer transition-all duration-150
										{isSelected
										? 'bg-violet-500/10 dark:bg-violet-500/12'
										: 'hover:bg-slate-100/80 dark:hover:bg-slate-700/30'}"
									onclick={() => onModelChange(mdl.engine.model.id)}
								>
									<div class="flex-shrink-0 w-4 h-4 rounded-full border-2 flex items-center justify-center mt-0.5
										{isSelected ? 'border-violet-600' : 'border-slate-300 dark:border-slate-600'}">
										{#if isSelected}
											<div class="w-2 h-2 rounded-full bg-violet-600"></div>
										{/if}
									</div>
									<div class="flex-1 min-w-0">
										<div class="flex items-center gap-2">
											<span class="text-sm font-medium text-slate-900 dark:text-slate-100">{mdl.engine.model.name}</span>
											{#if mdl.limit.input}
												<span class="text-2xs text-slate-400 dark:text-slate-500">{formatTokens(mdl.limit.input)}</span>
											{/if}
										</div>
										{#if getModelTags(mdl).length > 0}
										<div class="flex flex-wrap gap-1 mt-1">
											{#each getModelTags(mdl) as tag}
												<span class="px-1.5 py-0.5 text-3xs font-medium rounded bg-slate-100 dark:bg-slate-700/60 text-slate-500 dark:text-slate-400">{tag}</span>
											{/each}
										</div>
									{/if}
									</div>
								</button>

								<!-- Reasoning effort for this model, nested directly under its row (whether
									or not the model is selected) so it can never read as a global setting. -->
								{#if reasoningControl && reasoningControl.levels.length > 0}
									{@const reasoningDefault = settings.reasoningDefaults[mdl.engine.model.id] ?? reasoningControl.default ?? null}
									<div class="pl-10 pr-3 pb-3
										{isSelected ? 'bg-violet-500/10 dark:bg-violet-500/12' : ''}">
										<div>
											<div class="text-2xs font-semibold uppercase tracking-wide
												{isSelected ? 'text-violet-700/80 dark:text-violet-300/80' : 'text-slate-400 dark:text-slate-500'} mb-1.5">
												Reasoning effort
											</div>
											<div class="flex flex-wrap gap-1.5">
												{#each reasoningControl.levels as level (level.value)}
													{@const isLevelSelected = reasoningDefault === level.value}
													<button
														type="button"
														class="px-2.5 py-1 text-xs font-medium rounded-md border transition-all duration-150 cursor-pointer
															{isLevelSelected
																? 'border-violet-600 bg-violet-600 text-white'
																: 'border-slate-200 dark:border-slate-700 bg-white/70 dark:bg-slate-800/50 text-slate-600 dark:text-slate-400 hover:border-violet-500/40'}"
														onclick={() => setReasoningDefault(mdl.engine.model.id, level.value)}
													>
														{level.label}
													</button>
												{/each}
											</div>
										</div>
									</div>
								{/if}
							{/each}
						</div>
					{/if}
				</div>
			{/each}
		{/if}
	</div>
</div>
