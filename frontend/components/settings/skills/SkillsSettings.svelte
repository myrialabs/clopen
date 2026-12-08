<script lang="ts">
	import { onMount, untrack } from 'svelte';
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import Button from '$frontend/components/common/display/Button.svelte';
	import Input from '$frontend/components/common/form/Input.svelte';
	import Modal from '$frontend/components/common/overlay/Modal.svelte';
	import ArtifactGenerateBar from '$frontend/components/settings/common/ArtifactGenerateBar.svelte';
	import ItemRow from '$frontend/components/settings/common/ItemRow.svelte';
	import PillPicker from '$frontend/components/settings/common/PillPicker.svelte';
	import MoreOptions from '$frontend/components/settings/common/MoreOptions.svelte';
	import OptionCards from '$frontend/components/settings/common/OptionCards.svelte';
	import {
		skillsStore,
		type InstalledSkill,
		type MarketplaceSkill,
		type ParsedSkillPreview,
		type SkillEngine,
		type SkillTrigger
	} from '$frontend/stores/features/skills.svelte';
	import { projectArtifactsStore, splitFrontmatter, type ProjectItem } from '$frontend/stores/features/project-artifacts.svelte';
	import { projectState } from '$frontend/stores/core/projects.svelte';
	import { setActiveSection } from '$frontend/stores/ui/settings-modal.svelte';
	import { ENGINES } from '$shared/constants/engines';
	import { debug } from '$shared/utils/logger';

	interface Props {
		showHeader?: boolean;
	}

	const { showHeader = true }: Props = $props();

	/**
	 * One list for every skill the agent can use here: the ones on this machine
	 * (in `~/.agents/skills` or any tool's skills folder) and the ones the open
	 * repository carries. Where a skill lives only matters when editing it, so
	 * the list shows what it is and whether it's on — nothing else.
	 */
	type Row =
		| { key: string; kind: 'machine'; slug: string; name: string; description: string; skill: InstalledSkill }
		| { key: string; kind: 'project'; slug: string; name: string; description: string; item: ProjectItem };

	let activeTab = $state<'mine' | 'browse'>('mine');
	let filter = $state('');
	let searchInput = $state(skillsStore.catalogSearch);
	let busySlug = $state<string | null>(null);

	const project = $derived(projectState.currentProject);

	/** Engines as the skill settings name them (`claude`, not `claude-code`). */
	const SKILL_ENGINES: { id: SkillEngine; name: string }[] = ENGINES.map(engine => ({
		id: (engine.type === 'claude-code' ? 'claude' : engine.type) as SkillEngine,
		name: engine.name
	}));

	// Skills are folders anyone can add to — by hand, `npx skills`, another
	// tool — so the list is re-read when the section opens and whenever the
	// window comes back into focus.
	onMount(() => {
		void skillsStore.refreshInstalled();
		const onFocus = () => {
			void skillsStore.refreshInstalled();
			if (project?.id) void projectArtifactsStore.refresh(project.id);
		};
		window.addEventListener('focus', onFocus);
		return () => window.removeEventListener('focus', onFocus);
	});

	// The repository can change under Clopen at any moment; rescan when the
	// section opens and when the project changes.
	$effect(() => {
		const id = project?.id;
		if (id) untrack(() => void projectArtifactsStore.refresh(id));
	});

	const projectItems = $derived.by(() => {
		if (!project || projectArtifactsStore.scanProjectId !== project.id) return [];
		// A copy another repo folder overrides is not the one the agent uses.
		return (projectArtifactsStore.scan?.skills ?? []).filter(item => !item.shadowedBy);
	});

	const rows = $derived.by<Row[]>(() => {
		const q = filter.trim().toLowerCase();
		const all: Row[] = [
			...projectItems.map((item): Row => ({ key: `project:${item.path}`, kind: 'project', slug: item.slug, name: item.name, description: item.description, item })),
			...skillsStore.installed.map((skill): Row => ({ key: `machine:${skill.slug}`, kind: 'machine', slug: skill.slug, name: skill.name, description: skill.description, skill }))
		];
		return q ? all.filter(row => `${row.name} ${row.slug} ${row.description}`.toLowerCase().includes(q)) : all;
	});

	const catalog = $derived(skillsStore.catalog);
	const installedRefs = $derived(skillsStore.installedRefs);

	// Sentinel for infinite scroll in Browse.
	let sentinelEl = $state<HTMLDivElement | null>(null);
	$effect(() => {
		const el = sentinelEl;
		if (!el) return;
		const observer = new IntersectionObserver(
			(entries) => {
				if (entries[0]?.isIntersecting && skillsStore.catalogCursor && !skillsStore.catalogLoading) {
					skillsStore.loadMoreCatalog();
				}
			},
			{ rootMargin: '200px' }
		);
		observer.observe(el);
		return () => observer.disconnect();
	});

	async function onToggle(skill: InstalledSkill) {
		busySlug = skill.slug;
		try {
			await skillsStore.configure(skill.slug, { enabled: !skill.enabled });
		} catch (error) {
			debug.error('settings', 'toggle skill failed', error);
		} finally {
			busySlug = null;
		}
	}

	// ------------------------------------------------------------------------
	// Editor — one dialog for creating and editing, machine or repository.
	// ------------------------------------------------------------------------

	type RunMode = 'auto' | 'slash' | 'both';

	let editorOpen = $state(false);
	let editorMode = $state<'create' | 'edit'>('create');
	/** Where a new skill is saved, or where the edited one lives. */
	let edTarget = $state<'machine' | 'project'>('machine');
	let editorSkill = $state<InstalledSkill | null>(null);
	let editorItem = $state<ProjectItem | null>(null);
	let edName = $state('');
	let edSlug = $state('');
	let edSlugTouched = $state(false);
	let edDescription = $state('');
	let edBody = $state('');
	let edRun = $state<RunMode>('auto');
	let edArgumentHint = $state('');
	let edUses = $state<string[]>([]);
	/** Engines that load it on their own; empty = every engine. */
	let edEngines = $state<SkillEngine[]>([]);
	let showMore = $state(false);
	let editorError = $state<string | null>(null);
	let editorSaving = $state(false);
	let editorLoading = $state(false);

	const edTriggers = $derived<SkillTrigger[]>(edRun === 'both' ? ['auto', 'slash'] : [edRun]);
	const edIsSlash = $derived(edRun !== 'auto');
	const edIsAuto = $derived(edRun !== 'slash');
	const edAllEngines = $derived(edEngines.length === 0);
	/** A repository skill outside `.agents/skills` belongs to another tool; Clopen only reads it. */
	const edReadOnly = $derived(edTarget === 'project' && editorItem !== null && !editorItem.editable);
	/** Skills this one may require — itself excluded, since a cycle loads nothing extra. */
	const usesOptions = $derived(
		skillsStore.installed.filter(s => s.slug !== editorSkill?.slug).map(s => ({ id: s.slug, label: s.name }))
	);
	const engineOptions = SKILL_ENGINES.map(e => ({ id: e.id, label: e.name }));

	/** Where the skill works, in one plain sentence — the answer to "can every project use it?". */
	const scopeNote = $derived.by(() => {
		if (edTarget === 'project') return `Works only in ${project?.name ?? 'this project'}, on every engine.`;
		if (edEngines.length === 0) return 'Works in every project, on every engine.';
		return `Works in every project; picked up on its own only by ${edEngines.map(id => SKILL_ENGINES.find(e => e.id === id)?.name ?? id).join(', ')}.`;
	});

	const RUN_OPTIONS: { id: RunMode; label: string; detail: string }[] = [
		{ id: 'auto', label: 'Automatic', detail: 'The agent uses it when a task fits' },
		{ id: 'slash', label: 'Command', detail: 'Only when you type its /command' },
		{ id: 'both', label: 'Both', detail: 'Either way' }
	];
	const targetOptions = $derived([
		{ id: 'machine', label: 'All projects', detail: 'Saved to ~/.agents/skills' },
		{ id: 'project', label: `Only ${project?.name ?? 'this project'}`, detail: 'Saved in the repository' }
	]);

	function runModeOf(triggers: SkillTrigger[]): RunMode {
		return triggers.includes('auto') && triggers.includes('slash') ? 'both' : triggers.includes('slash') ? 'slash' : 'auto';
	}

	/** Normalise the way the backend does, so the field shows the id that will be saved. */
	function toSlug(input: string): string {
		return input
			.toLowerCase()
			.normalize('NFKD')
			.replace(/[^a-z0-9]+/g, '-')
			.replace(/^-+|-+$/g, '')
			.slice(0, 64)
			.replace(/-+$/g, '');
	}

	// While creating, the id follows the name until it is typed in.
	$effect(() => {
		if (editorMode === 'create' && !edSlugTouched) edSlug = toSlug(edName);
	});

	const edBodyPlaceholder = $derived(
		edIsSlash
			? 'Review pull request $ARGUMENTS.\n\nSummarise what changed, then flag anything risky.'
			: '# Instructions\n\nStep-by-step guidance the agent follows when this skill runs.'
	);

	function resetEditor() {
		edName = '';
		edSlug = '';
		edSlugTouched = false;
		edDescription = '';
		edBody = '';
		edRun = 'auto';
		edArgumentHint = '';
		edUses = [];
		edEngines = [];
		showMore = false;
		editorError = null;
		editorSkill = null;
		editorItem = null;
	}

	function openCreate() {
		resetEditor();
		editorMode = 'create';
		edTarget = 'machine';
		editorOpen = true;
	}

	function fillFromSkill(skill: InstalledSkill) {
		editorSkill = skill;
		edName = skill.name;
		edSlug = skill.slug;
		edDescription = skill.description;
		edRun = runModeOf(skill.triggers);
		edArgumentHint = skill.argumentHint ?? '';
		edUses = [...skill.uses];
		edEngines = [...skill.engines];
	}

	async function openRow(row: Row) {
		resetEditor();
		editorMode = 'edit';
		editorOpen = true;
		editorLoading = true;
		try {
			if (row.kind === 'machine') {
				edTarget = 'machine';
				fillFromSkill(row.skill);
				edBody = (await skillsStore.getDetail(row.slug)).body;
			} else {
				edTarget = 'project';
				editorItem = row.item;
				edName = row.item.slug;
				edSlug = row.item.slug;
				edDescription = row.item.description;
				edBody = splitFrontmatter(await projectArtifactsStore.read(project!.id, row.item.path)).body;
			}
		} catch (error) {
			editorError = error instanceof Error ? error.message : 'Failed to load skill';
		} finally {
			editorLoading = false;
		}
	}

	function closeEditor() {
		editorOpen = false;
		editorError = null;
	}

	function toggleEngine(id: string) {
		// Unticking one engine from "all" leaves every other engine on.
		const current = edAllEngines ? SKILL_ENGINES.map(e => e.id) : edEngines;
		const next = current.includes(id as SkillEngine) ? current.filter(e => e !== id) : [...current, id as SkillEngine];
		// All ticked is the same as "all", and stays that way when engines are added later.
		edEngines = next.length === SKILL_ENGINES.length ? [] : next.length > 0 ? next : edEngines;
	}

	function toggleUses(slug: string) {
		edUses = edUses.includes(slug) ? edUses.filter(u => u !== slug) : [...edUses, slug];
	}

	async function saveEditor() {
		if (!edName.trim()) { editorError = 'A name is required'; return; }
		if (!edDescription.trim()) { editorError = 'A description is required'; return; }
		if (!edBody.trim()) { editorError = 'Instructions are required'; return; }
		editorSaving = true;
		editorError = null;
		try {
			if (edTarget === 'project') {
				await projectArtifactsStore.saveSkill(project!.id, {
					...(editorItem ? { originalSlug: editorItem.slug } : {}),
					name: edName.trim(),
					description: edDescription.trim(),
					body: edBody
				});
				await skillsStore.fetchAvailable();
			} else {
				const payload = {
					// Create only — the id is what `/slug`, `uses:` and Profiles point at.
					...(editorMode === 'create' && edSlug.trim() && { slug: edSlug.trim() }),
					name: edName.trim(),
					description: edDescription.trim(),
					body: edBody,
					triggers: edTriggers,
					argumentHint: edIsSlash ? (edArgumentHint.trim() || null) : null,
					uses: edUses
				};
				if (editorMode === 'create') {
					const created = await skillsStore.create(payload);
					if (edEngines.length > 0) await skillsStore.configure(created.slug, { engines: edEngines });
				} else if (editorSkill) {
					await skillsStore.update(editorSkill.slug, payload);
					const enginesChanged = [...edEngines].sort().join() !== [...editorSkill.engines].sort().join();
					if (enginesChanged) await skillsStore.configure(editorSkill.slug, { engines: edEngines });
				}
			}
			closeEditor();
		} catch (error) {
			editorError = error instanceof Error ? error.message : 'Save failed';
		} finally {
			editorSaving = false;
		}
	}

	async function copyToAgents() {
		if (!editorItem || !project) return;
		editorSaving = true;
		editorError = null;
		try {
			await projectArtifactsStore.copyToAgents(project.id, 'skill', editorItem.path);
			closeEditor();
		} catch (error) {
			editorError = error instanceof Error ? error.message : 'Copy failed';
		} finally {
			editorSaving = false;
		}
	}

	// ------------------------------------------------------------------------
	// Delete — asked from the editor, so the list carries no action buttons.
	// ------------------------------------------------------------------------

	let confirmDelete = $state(false);
	let deleting = $state(false);
	const deletePath = $derived(
		edTarget === 'project' ? (editorItem?.path ?? '') : (editorSkill?.path ?? '')
	);

	async function runDelete() {
		deleting = true;
		try {
			if (edTarget === 'project' && editorItem && project) {
				await projectArtifactsStore.deleteSkill(project.id, editorItem.slug);
				await skillsStore.fetchAvailable();
			} else if (editorSkill) {
				await skillsStore.remove(editorSkill.slug);
			}
			confirmDelete = false;
			closeEditor();
		} catch (error) {
			editorError = error instanceof Error ? error.message : 'Delete failed';
			confirmDelete = false;
		} finally {
			deleting = false;
		}
	}

	// ------------------------------------------------------------------------
	// Import (paste / upload a SKILL.md)
	// ------------------------------------------------------------------------

	let importOpen = $state(false);
	let importText = $state('');
	let importPreview = $state<ParsedSkillPreview | null>(null);
	let importParsing = $state(false);
	let importSaving = $state(false);
	let importError = $state<string | null>(null);

	function openImport() {
		importOpen = true;
		importText = '';
		importPreview = null;
		importError = null;
	}

	function closeImport() {
		importOpen = false;
		importPreview = null;
		importError = null;
	}

	async function runImportPreview() {
		importParsing = true;
		importError = null;
		try {
			importPreview = await skillsStore.parseImport(importText);
		} catch (error) {
			importError = error instanceof Error ? error.message : 'Failed to parse SKILL.md';
		} finally {
			importParsing = false;
		}
	}

	async function commitImport() {
		importSaving = true;
		importError = null;
		try {
			await skillsStore.import(importText);
			closeImport();
			activeTab = 'mine';
		} catch (error) {
			importError = error instanceof Error ? error.message : 'Import failed';
		} finally {
			importSaving = false;
		}
	}

	function onUploadFile(event: Event) {
		const input = event.target as HTMLInputElement;
		const file = input.files?.[0];
		if (!file) return;
		const reader = new FileReader();
		reader.onload = () => {
			importText = String(reader.result ?? '');
			importPreview = null;
		};
		reader.readAsText(file);
		input.value = '';
	}

	// ------------------------------------------------------------------------
	// Browse + install from the registry
	// ------------------------------------------------------------------------

	let installOpen = $state(false);
	let installTarget = $state<MarketplaceSkill | null>(null);
	let inName = $state('');
	let inDescription = $state('');
	let inLicense = $state('');
	let inBody = $state('');
	let installLoading = $state(false);
	let installSaving = $state(false);
	let installError = $state<string | null>(null);
	/** Shown on the Browse tab when a skill's SKILL.md couldn't be loaded. */
	let installWarning = $state<string | null>(null);

	async function openInstall(skill: MarketplaceSkill) {
		installTarget = skill;
		inName = skill.name;
		inDescription = skill.description;
		inLicense = '';
		inBody = '';
		installError = null;
		installWarning = null;
		installLoading = true;
		installOpen = true;
		try {
			const detail = await skillsStore.marketplaceDetail(skill.ref);
			inName = detail.name;
			inDescription = detail.description;
			inLicense = detail.license ?? '';
			inBody = detail.body;
		} catch (error) {
			// Nothing to review — skip the editor and warn on the Browse tab instead.
			debug.error('settings', 'load marketplace skill failed', error);
			installWarning = `Can't install "${skill.name}": ${error instanceof Error ? error.message : 'failed to load skill'}`;
			closeInstall();
		} finally {
			installLoading = false;
		}
	}

	function closeInstall() {
		installOpen = false;
		installTarget = null;
		installError = null;
	}

	async function confirmInstall() {
		if (!installTarget) return;
		if (!inName.trim()) { installError = 'A name is required'; return; }
		if (!inDescription.trim()) { installError = 'A description is required'; return; }
		installSaving = true;
		installError = null;
		try {
			await skillsStore.install(installTarget.ref, {
				name: inName.trim(),
				description: inDescription.trim(),
				license: inLicense.trim() || null,
				body: inBody
			});
			closeInstall();
		} catch (error) {
			debug.error('settings', 'install skill failed', error);
			installError = error instanceof Error ? error.message : 'Install failed';
		} finally {
			installSaving = false;
		}
	}

	function goBrowse() {
		activeTab = 'browse';
		if (catalog.length === 0 && !skillsStore.catalogLoading) skillsStore.loadCatalog(false);
	}

	function runSearch() {
		skillsStore.searchCatalog(searchInput.trim());
	}

	function formatStars(n: number): string {
		if (n >= 1000) return `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}k`;
		return String(n);
	}

	const tabClass = (active: boolean) =>
		`px-3 py-1.5 text-sm font-semibold rounded-md transition-colors whitespace-nowrap ${
			active ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 shadow-sm' : 'text-slate-500 hover:text-slate-700 dark:hover:text-slate-300'
		}`;
</script>

<div class="space-y-5">
	{#if showHeader}
		<div>
			<h3 class="text-base font-bold text-slate-900 dark:text-slate-100 mb-1.5">Skills</h3>
			<p class="text-sm text-slate-600 dark:text-slate-500">
				Reusable instructions, shared with your other AI tools.
			</p>
		</div>
	{/if}

	<div class="space-y-2">
		{#if activeTab === 'mine'}
			<div class="flex items-center gap-2">
				<div class="relative flex-1 min-w-0">
					<Icon name="lucide:search" class="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400 pointer-events-none" />
					<input
						type="text"
						bind:value={filter}
						placeholder="Search skills…"
						class="w-full pl-9 pr-3 py-2 text-sm bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg outline-none focus:ring-2 focus:ring-violet-500/20 focus:border-violet-600 transition-colors text-slate-900 dark:text-slate-100 placeholder-slate-400"
					/>
				</div>
				<Button variant="outline" size="sm" class="gap-1.5 shrink-0" onclick={openImport}>
					<Icon name="lucide:upload" class="w-4 h-4" />
					Import
				</Button>
				<Button variant="primary" size="sm" class="gap-1.5 shrink-0" onclick={openCreate}>
					<Icon name="lucide:plus" class="w-4 h-4" />
					New
				</Button>
			</div>
		{:else}
			<form class="flex items-center gap-2" onsubmit={(e) => { e.preventDefault(); runSearch(); }}>
				<div class="relative flex-1 min-w-0">
					<Icon name="lucide:search" class="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400 pointer-events-none" />
					<input
						type="text"
						bind:value={searchInput}
						placeholder="Search the registry (e.g. pdf, frontend, testing)…"
						class="w-full pl-9 pr-3 py-2 text-sm bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg outline-none focus:ring-2 focus:ring-violet-500/20 focus:border-violet-600 transition-colors text-slate-900 dark:text-slate-100 placeholder-slate-400"
					/>
				</div>
				{#if skillsStore.catalogLoading}
					<Button variant="outline" size="sm" class="shrink-0" onclick={() => skillsStore.cancelSearch()}>Cancel</Button>
				{:else}
					<Button type="submit" variant="primary" size="sm" class="shrink-0" onclick={runSearch}>Search</Button>
				{/if}
			</form>
		{/if}
		<div class="flex gap-1 p-1 bg-slate-100 dark:bg-slate-900 rounded-lg" role="tablist">
			<button type="button" role="tab" aria-selected={activeTab === 'mine'} class={tabClass(activeTab === 'mine')} onclick={() => (activeTab = 'mine')}>
				My skills
			</button>
			<button type="button" role="tab" aria-selected={activeTab === 'browse'} class={tabClass(activeTab === 'browse')} onclick={goBrowse}>
				Browse
			</button>
		</div>
	</div>

	{#if activeTab === 'mine'}
		{#if rows.length === 0 && !filter.trim()}
			<div class="flex flex-col items-center gap-2 py-10 text-center">
				<Icon name="lucide:graduation-cap" class="w-8 h-8 text-slate-400" />
				<p class="text-sm text-slate-500 dark:text-slate-400">No skills yet.</p>
				<Button variant="outline" size="sm" onclick={goBrowse}>Browse the registry</Button>
			</div>
		{:else if rows.length === 0}
			<p class="text-sm text-slate-500 dark:text-slate-400 text-center py-6">No skill matches "{filter}".</p>
		{:else}
			<div class="divide-y divide-slate-200 dark:divide-slate-800 border border-slate-200 dark:border-slate-800 rounded-xl bg-white dark:bg-slate-900 overflow-hidden">
				{#each rows as row (row.key)}
					{#if row.kind === 'machine'}
						<ItemRow
							name={row.name}
							description={row.description}
							command={row.skill.triggers.includes('slash') ? `/${row.slug}` : null}
							enabled={row.skill.enabled}
							busy={busySlug === row.slug}
							onToggle={() => onToggle(row.skill)}
							onOpen={() => openRow(row)}
						/>
					{:else}
						<ItemRow
							name={row.name}
							description={row.description}
							tag={project?.name ?? 'Project'}
							tagIcon="lucide:folder-git-2"
							tagTitle="From the {project?.name} repository — always on while you work in it"
							onOpen={() => openRow(row)}
						/>
					{/if}
				{/each}
			</div>
		{/if}
	{:else}
		{#if skillsStore.catalogError}
			<div class="flex items-start gap-2 p-3 bg-red-500/5 border border-red-500/20 rounded-lg text-sm text-red-600 dark:text-red-400">
				<Icon name="lucide:triangle-alert" class="w-4 h-4 mt-0.5 shrink-0" />
				<span>{skillsStore.catalogError}</span>
			</div>
		{/if}

		{#if skillsStore.catalogLoadingFresh}
			<div class="space-y-3">
				{#each [0, 1, 2, 3, 4] as i (i)}
					<div class="h-16 rounded-xl bg-slate-100 dark:bg-slate-800/60 animate-pulse"></div>
				{/each}
			</div>
		{:else}
			<div class="divide-y divide-slate-200 dark:divide-slate-800 border border-slate-200 dark:border-slate-800 rounded-xl bg-white dark:bg-slate-900 overflow-hidden">
				{#each catalog as skill (skill.ref)}
					{@const alreadyInstalled = installedRefs.has(skill.ref)}
					<div class="flex items-center gap-3 px-4 py-3">
						<div class="flex-1 min-w-0">
							<div class="flex items-center gap-2 min-w-0">
								<span class="font-semibold text-slate-900 dark:text-slate-100 truncate">{skill.name}</span>
								{#if skill.verified}
									<Icon name="lucide:shield-check" class="w-3.5 h-3.5 shrink-0 text-emerald-500" />
								{/if}
								{#if skill.stars != null}
									<span class="inline-flex items-center gap-0.5 text-[11px] text-slate-400 shrink-0">
										<Icon name="lucide:star" class="w-3 h-3" />{formatStars(skill.stars)}
									</span>
								{/if}
								{#if skill.homepage}
									<a href={skill.homepage} target="_blank" rel="noopener" class="text-slate-400 hover:text-violet-600 shrink-0" title="Source">
										<Icon name="lucide:external-link" class="w-3 h-3" />
									</a>
								{/if}
							</div>
							{#if skill.description}
								<p class="text-xs text-slate-500 dark:text-slate-400 mt-0.5 truncate">{skill.description}</p>
							{/if}
						</div>
						{#if alreadyInstalled}
							<span class="inline-flex items-center gap-1 text-xs font-semibold text-emerald-600 dark:text-emerald-400 shrink-0">
								<Icon name="lucide:check" class="w-4 h-4" /> Added
							</span>
						{:else}
							<Button variant="outline" size="sm" class="shrink-0" onclick={() => openInstall(skill)}>Add</Button>
						{/if}
					</div>
				{/each}
			</div>

			{#if skillsStore.catalogCursor}
				<div bind:this={sentinelEl} class="h-4"></div>
			{/if}

			{#if skillsStore.catalogLoading && catalog.length > 0}
				<div class="flex justify-center py-4">
					<div class="w-5 h-5 border-2 border-violet-600 border-t-transparent rounded-full animate-spin"></div>
				</div>
			{/if}

			{#if catalog.length === 0 && !skillsStore.catalogError}
				<p class="text-sm text-slate-500 dark:text-slate-400 text-center py-6">No results. Try a different search.</p>
			{/if}
		{/if}
	{/if}
</div>

<!-- Editor -->
<Modal isOpen={editorOpen} onClose={closeEditor} title={editorMode === 'create' ? 'New skill' : edReadOnly ? edName : 'Edit skill'} size="lg">
	{#snippet children()}
		<div class="space-y-4 text-sm">
			{#if edReadOnly && editorItem}
				<p class="text-xs text-slate-500 dark:text-slate-400">
					From <code class="text-[11px]">{editorItem.path}</code> in this repository, which another tool owns. Copy it to <code class="text-[11px]">.agents/skills</code> to edit it here.
				</p>
				<pre class="max-h-[60vh] overflow-auto p-3 text-xs font-mono whitespace-pre-wrap bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg text-slate-700 dark:text-slate-300">{edBody}</pre>
			{:else}
				{#if editorMode === 'create' && project}
					<div class="space-y-1.5">
						<p class="block text-sm font-semibold text-slate-700 dark:text-slate-300">Use in</p>
						<OptionCards options={targetOptions} value={edTarget} onChange={(id) => (edTarget = id as 'machine' | 'project')} />
					</div>
				{/if}

				<ArtifactGenerateBar
					artifactType={edIsSlash && !edIsAuto ? 'command' : 'skill'}
					placeholder={'Describe the skill, e.g. "extract tables from PDF files"'}
					onNavigateArtifacts={() => { closeEditor(); setActiveSection('artifacts'); }}
					onGenerated={(f) => {
						if (typeof f.name === 'string') edName = f.name;
						if (typeof f.description === 'string') edDescription = f.description;
						if (typeof f.argumentHint === 'string') edArgumentHint = f.argumentHint;
						if (typeof f.body === 'string') edBody = f.body;
					}}
				/>

				<Input label="Name" required type="text" placeholder="e.g. PDF processing" bind:value={edName} />

				<div class="space-y-1">
					<Input label="When to use it" required type="text" placeholder="e.g. Extract text and tables from PDF files" bind:value={edDescription} />
					<p class="text-[11px] text-slate-400">The agent reads this to decide whether the skill fits.</p>
				</div>

				{#if edTarget === 'machine'}
					<div class="space-y-1.5">
						<p class="block text-sm font-semibold text-slate-700 dark:text-slate-300">Runs</p>
						<OptionCards options={RUN_OPTIONS} value={edRun} onChange={(id) => (edRun = id as RunMode)} />
						{#if edIsSlash}
							<p class="text-[11px] text-slate-400">Run it by typing <code class="text-violet-600 dark:text-violet-400">/{edSlug || 'name'}</code> in chat.</p>
						{/if}
					</div>
					{#if edIsSlash}
						<Input label="What to type after it (optional)" type="text" placeholder="e.g. [pr-number]" bind:value={edArgumentHint} />
					{/if}
				{/if}

				<div class="space-y-1">
					<p class="block text-sm font-semibold text-slate-700 dark:text-slate-300">Instructions</p>
					<textarea
						bind:value={edBody}
						rows="12"
						disabled={editorLoading}
						placeholder={edBodyPlaceholder}
						class="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg outline-none focus:ring-2 focus:ring-violet-500/20 focus:border-violet-600 transition-colors text-slate-900 dark:text-slate-100 placeholder-slate-400 resize-y disabled:opacity-50"
					></textarea>
				</div>

				<p class="flex items-center gap-1.5 text-[11px] text-slate-400" title={editorSkill?.path ?? editorItem?.path ?? ''}>
					<Icon name="lucide:globe" class="w-3.5 h-3.5 shrink-0" />
					{scopeNote}
				</p>

				{#if edTarget === 'machine'}
					<MoreOptions bind:open={showMore}>
						{#if editorMode === 'create'}
							<div class="space-y-1">
								<label for="skill-id" class="block text-sm font-semibold text-slate-700 dark:text-slate-300">ID</label>
								<!-- Normalised on blur: doing it per keystroke eats the space before it becomes a hyphen. -->
								<input
									id="skill-id"
									type="text"
									placeholder="pdf-processing"
									bind:value={edSlug}
									oninput={() => (edSlugTouched = true)}
									onblur={() => (edSlug = toSlug(edSlug))}
									class="block w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-600 rounded-lg outline-none focus:border-violet-500 focus:ring-2 focus:ring-violet-200 dark:focus:ring-violet-900/20 transition-colors text-slate-900 dark:text-slate-100 placeholder-slate-400"
								/>
								<p class="text-[11px] text-slate-400">Follows the name. It is also the /command, so it can't change later.</p>
							</div>
						{/if}

						{#if edIsAuto}
							<div class="space-y-1.5">
								<p class="block text-sm font-semibold text-slate-700 dark:text-slate-300">Engines</p>
								<p class="text-[11px] text-slate-400">Which engines may use it on their own. Commands and <code>@</code> work everywhere.</p>
								<PillPicker options={engineOptions} selected={edEngines} allWhenEmpty onToggle={toggleEngine} />
							</div>
						{/if}

						{#if usesOptions.length > 0}
							<div class="space-y-1.5">
								<p class="block text-sm font-semibold text-slate-700 dark:text-slate-300">Also load</p>
								<p class="text-[11px] text-slate-400">Skills always loaded together with this one.</p>
								<PillPicker options={usesOptions} selected={edUses} onToggle={toggleUses} />
							</div>
						{/if}
					</MoreOptions>
				{/if}
			{/if}

			{#if editorError}
				<p class="text-xs text-red-500">{editorError}</p>
			{/if}
		</div>
	{/snippet}
	{#snippet footer()}
		{#if editorMode === 'edit' && !edReadOnly}
			<Button variant="ghost" class="mr-auto !text-rose-600" onclick={() => (confirmDelete = true)}>Delete</Button>
		{/if}
		<Button variant="ghost" onclick={closeEditor}>{edReadOnly ? 'Close' : 'Cancel'}</Button>
		{#if edReadOnly}
			<Button variant="primary" loading={editorSaving} onclick={copyToAgents}>Copy to edit</Button>
		{:else}
			<Button variant="primary" loading={editorSaving} disabled={editorLoading} onclick={saveEditor}>{editorMode === 'create' ? 'Create' : 'Save'}</Button>
		{/if}
	{/snippet}
</Modal>

<!-- Delete confirmation -->
<Modal isOpen={confirmDelete} onClose={() => (confirmDelete = false)} title="Delete skill" size="sm">
	{#snippet children()}
		<p class="text-sm text-slate-600 dark:text-slate-300">
			Delete <span class="font-semibold text-slate-900 dark:text-slate-100">{edName}</span>? Its folder
			<code class="text-[11px] break-all">{deletePath}</code> is removed{edTarget === 'machine' ? ', so your other AI tools lose it too' : ' from the repository'}.
			{#if editorSkill && editorSkill.copies.length > 1}
				The copy in <code class="text-[11px] break-all">{editorSkill.copies[1].path}</code> is used from then on.
			{/if}
		</p>
	{/snippet}
	{#snippet footer()}
		<Button variant="ghost" onclick={() => (confirmDelete = false)}>Cancel</Button>
		<Button variant="danger" loading={deleting} onclick={runDelete}>Delete</Button>
	{/snippet}
</Modal>

<!-- Install (review a registry skill before adding it) -->
<Modal isOpen={installOpen} onClose={closeInstall} title="Add skill" size="lg">
	{#snippet children()}
		{#if installLoading}
			<div class="flex items-center justify-center gap-2 py-10 text-sm text-slate-500 dark:text-slate-400">
				<div class="w-4 h-4 border-2 border-violet-600 border-t-transparent rounded-full animate-spin"></div>
				Loading skill…
			</div>
		{:else}
			<div class="space-y-4 text-sm">
				<Input label="Name" required type="text" placeholder="e.g. PDF processing" bind:value={inName} />
				<div class="space-y-1">
					<Input label="When to use it" required type="text" placeholder="What it does and when to use it" bind:value={inDescription} />
					<p class="text-[11px] text-slate-400">The agent reads this to decide whether the skill fits.</p>
				</div>
				<div class="space-y-1">
					<p class="block text-sm font-semibold text-slate-700 dark:text-slate-300">Instructions</p>
					<textarea
						bind:value={inBody}
						rows="12"
						class="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg outline-none focus:ring-2 focus:ring-violet-500/20 focus:border-violet-600 transition-colors text-slate-900 dark:text-slate-100 placeholder-slate-400 resize-y"
					></textarea>
					<p class="text-[11px] text-slate-400">Review before adding — edits are saved with the skill.</p>
				</div>
				{#if installError}
					<p class="text-xs text-red-500">{installError}</p>
				{/if}
			</div>
		{/if}
	{/snippet}
	{#snippet footer()}
		<Button variant="ghost" onclick={closeInstall}>Cancel</Button>
		<Button variant="primary" loading={installSaving} disabled={installLoading} onclick={confirmInstall}>Add</Button>
	{/snippet}
</Modal>

<Modal isOpen={installWarning !== null} onClose={() => (installWarning = null)} title="Can't add skill" size="sm">
	{#snippet children()}
		<div class="flex items-start gap-2.5 text-sm text-amber-700 dark:text-amber-400">
			<Icon name="lucide:triangle-alert" class="w-4 h-4 mt-0.5 shrink-0" />
			<span class="break-words min-w-0">{installWarning}</span>
		</div>
	{/snippet}
	{#snippet footer()}
		<Button variant="primary" onclick={() => (installWarning = null)}>OK</Button>
	{/snippet}
</Modal>

<!-- Import -->
<Modal isOpen={importOpen} onClose={closeImport} title="Import skill" size="lg">
	{#snippet children()}
		<div class="space-y-4 text-sm">
			<div class="flex items-center justify-between gap-2">
				<p class="text-xs text-slate-500 dark:text-slate-400">Paste a SKILL.md or a command file, or upload one.</p>
				<label class="inline-flex items-center gap-1.5 text-xs font-semibold text-violet-600 hover:text-violet-700 cursor-pointer">
					<Icon name="lucide:upload" class="w-3.5 h-3.5" />
					Upload file
					<input type="file" accept=".md,text/markdown,text/plain" class="hidden" onchange={onUploadFile} />
				</label>
			</div>
			<textarea
				bind:value={importText}
				rows="10"
				placeholder={'---\nname: pdf-processing\ndescription: Extract text from PDFs. Use when working with PDF files.\n---\n\n# Instructions\n...'}
				class="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg outline-none focus:ring-2 focus:ring-violet-500/20 focus:border-violet-600 transition-colors text-slate-900 dark:text-slate-100 placeholder-slate-400 resize-y"
			></textarea>

			{#if importPreview}
				<div class="p-3 bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg space-y-1">
					<div class="flex items-center gap-2 flex-wrap">
						<span class="font-semibold text-slate-900 dark:text-slate-100">{importPreview.name || '(unnamed)'}</span>
						<span class="text-[10px] px-1.5 py-0.5 rounded bg-violet-500/10 text-violet-600 dark:text-violet-400">
							{importPreview.triggers.length === 2 ? 'both' : importPreview.triggers[0] === 'slash' ? 'command' : 'automatic'}
						</span>
					</div>
					<p class="text-xs text-slate-500 dark:text-slate-400">{importPreview.description || '(no description)'}</p>
					{#each importPreview.warnings as w (w)}
						<p class="text-[11px] text-amber-600 dark:text-amber-400">{w}</p>
					{/each}
				</div>
			{/if}

			{#if importError}
				<p class="text-xs text-red-500">{importError}</p>
			{/if}
		</div>
	{/snippet}
	{#snippet footer()}
		<Button variant="ghost" onclick={closeImport}>Cancel</Button>
		{#if !importPreview}
			<Button variant="primary" loading={importParsing} disabled={!importText.trim()} onclick={runImportPreview}>Preview</Button>
		{:else}
			<Button variant="primary" loading={importSaving} onclick={commitImport}>Import</Button>
		{/if}
	{/snippet}
</Modal>
