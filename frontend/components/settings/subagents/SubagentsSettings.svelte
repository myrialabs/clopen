<script lang="ts">
	import { onMount, untrack } from 'svelte';
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import Button from '$frontend/components/common/display/Button.svelte';
	import Input from '$frontend/components/common/form/Input.svelte';
	import Modal from '$frontend/components/common/overlay/Modal.svelte';
	import ArtifactGenerateBar from '$frontend/components/settings/common/ArtifactGenerateBar.svelte';
	import ArtifactModelField from '$frontend/components/settings/common/ArtifactModelField.svelte';
	import ArtifactToolsField from '$frontend/components/settings/common/ArtifactToolsField.svelte';
	import ItemRow from '$frontend/components/settings/common/ItemRow.svelte';
	import MoreOptions from '$frontend/components/settings/common/MoreOptions.svelte';
	import OptionCards from '$frontend/components/settings/common/OptionCards.svelte';
	import { subagentsStore, type InstalledSubagent } from '$frontend/stores/features/subagents.svelte';
	import { projectArtifactsStore, splitFrontmatter, type ProjectItem } from '$frontend/stores/features/project-artifacts.svelte';
	import { projectState } from '$frontend/stores/core/projects.svelte';
	import type { EngineValueMap } from '$frontend/stores/features/artifacts';
	import { setActiveSection } from '$frontend/stores/ui/settings-modal.svelte';
	import { debug } from '$shared/utils/logger';

	interface Props {
		showHeader?: boolean;
	}

	const { showHeader = true }: Props = $props();

	/**
	 * One list for every subagent the agent can delegate to here: the ones
	 * installed in Clopen and the ones the open repository carries. Same shape
	 * as Skills — the row says what it is and whether it's on; the rest is in
	 * its editor.
	 */
	type Row =
		| { key: string; kind: 'machine'; name: string; description: string; subagent: InstalledSubagent }
		| { key: string; kind: 'project'; name: string; description: string; item: ProjectItem };

	let filter = $state('');
	let busyId = $state<number | null>(null);

	const project = $derived(projectState.currentProject);

	onMount(() => {
		void subagentsStore.refreshInstalled();
		// A repository file can change behind Clopen's back; re-read on focus.
		const onFocus = () => {
			void subagentsStore.refreshInstalled();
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
		return (projectArtifactsStore.scan?.subagents ?? []).filter(item => !item.shadowedBy);
	});

	const rows = $derived.by<Row[]>(() => {
		const q = filter.trim().toLowerCase();
		const all: Row[] = [
			...projectItems.map((item): Row => ({ key: `project:${item.path}`, kind: 'project', name: item.name, description: item.description, item })),
			...subagentsStore.installed.map((subagent): Row => ({ key: `machine:${subagent.id}`, kind: 'machine', name: subagent.name, description: subagent.description, subagent }))
		];
		return q ? all.filter(row => `${row.name} ${row.description}`.toLowerCase().includes(q)) : all;
	});

	async function onToggle(subagent: InstalledSubagent) {
		busyId = subagent.id;
		try {
			await subagentsStore.toggle(subagent.id, !subagent.enabled);
		} catch (error) {
			debug.error('settings', 'toggle subagent failed', error);
		} finally {
			busyId = null;
		}
	}

	// ------------------------------------------------------------------------
	// Editor — one dialog for creating and editing, installed or repository.
	// ------------------------------------------------------------------------

	let editorOpen = $state(false);
	let editorMode = $state<'create' | 'edit'>('create');
	let edTarget = $state<'machine' | 'project'>('machine');
	let editorSubagent = $state<InstalledSubagent | null>(null);
	let editorItem = $state<ProjectItem | null>(null);
	let edName = $state('');
	let edDescription = $state('');
	let edBody = $state('');
	let edToolsByEngine = $state<EngineValueMap>({});
	let edModelByEngine = $state<EngineValueMap>({});
	/** A repository subagent's own `tools` / `model` lines. */
	let edTools = $state('');
	let edModel = $state('');
	let showMore = $state(false);
	let editorError = $state<string | null>(null);
	let editorSaving = $state(false);
	let editorLoading = $state(false);

	/** A repository subagent outside `.agents/agents` belongs to another tool; Clopen only reads it. */
	const edReadOnly = $derived(edTarget === 'project' && editorItem !== null && !editorItem.editable);
	const scopeNote = $derived(
		edTarget === 'project'
			? `Works only in ${project?.name ?? 'this project'}.`
			: 'Works in every project, on every engine that can delegate.'
	);

	function resetEditor() {
		edName = '';
		edDescription = '';
		edBody = '';
		edToolsByEngine = {};
		edModelByEngine = {};
		edTools = '';
		edModel = '';
		showMore = false;
		editorError = null;
		editorSubagent = null;
		editorItem = null;
	}

	function openCreate() {
		resetEditor();
		editorMode = 'create';
		edTarget = 'machine';
		edBody = '# Role\n\nDescribe the subagent\'s role and how it should behave.\n';
		editorOpen = true;
	}

	async function openRow(row: Row) {
		resetEditor();
		editorMode = 'edit';
		editorOpen = true;
		editorLoading = true;
		try {
			if (row.kind === 'machine') {
				edTarget = 'machine';
				editorSubagent = row.subagent;
				edName = row.subagent.name;
				edDescription = row.subagent.description;
				edToolsByEngine = { ...row.subagent.toolsByEngine };
				edModelByEngine = { ...row.subagent.modelByEngine };
				edBody = (await subagentsStore.getDetail(row.subagent.id)).body;
			} else {
				edTarget = 'project';
				editorItem = row.item;
				edName = row.item.slug;
				edDescription = row.item.description;
				const { frontmatter, body } = splitFrontmatter(await projectArtifactsStore.read(project!.id, row.item.path));
				edTools = frontmatter.tools ?? '';
				edModel = frontmatter.model ?? '';
				edBody = body;
			}
		} catch (error) {
			editorError = error instanceof Error ? error.message : 'Failed to load subagent';
		} finally {
			editorLoading = false;
		}
	}

	function closeEditor() {
		editorOpen = false;
		editorError = null;
	}

	async function saveEditor() {
		if (!edName.trim()) { editorError = 'A name is required'; return; }
		if (!edDescription.trim()) { editorError = 'A description is required'; return; }
		editorSaving = true;
		editorError = null;
		try {
			if (edTarget === 'project') {
				await projectArtifactsStore.saveSubagent(project!.id, {
					...(editorItem ? { originalSlug: editorItem.slug } : {}),
					name: edName.trim(),
					description: edDescription.trim(),
					tools: edTools,
					model: edModel,
					body: edBody
				});
			} else {
				const payload = {
					name: edName.trim(),
					description: edDescription.trim(),
					toolsByEngine: edToolsByEngine,
					modelByEngine: edModelByEngine,
					body: edBody
				};
				if (editorMode === 'create') await subagentsStore.create(payload);
				else if (editorSubagent) await subagentsStore.update(editorSubagent.id, payload);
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
			await projectArtifactsStore.copyToAgents(project.id, 'subagent', editorItem.path);
			closeEditor();
		} catch (error) {
			editorError = error instanceof Error ? error.message : 'Copy failed';
		} finally {
			editorSaving = false;
		}
	}

	// --- Delete, asked from the editor ---
	let confirmDelete = $state(false);
	let deleting = $state(false);

	async function runDelete() {
		deleting = true;
		try {
			if (edTarget === 'project' && editorItem && project) {
				await projectArtifactsStore.deleteSubagent(project.id, editorItem.slug);
			} else if (editorSubagent) {
				await subagentsStore.remove(editorSubagent.id);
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

	// --- Import (paste / upload a subagent .md) ---
	let importOpen = $state(false);
	let importText = $state('');
	let importSaving = $state(false);
	let importError = $state<string | null>(null);

	function openImport() {
		importOpen = true;
		importText = '';
		importError = null;
	}

	function closeImport() {
		importOpen = false;
		importError = null;
	}

	async function commitImport() {
		importSaving = true;
		importError = null;
		try {
			await subagentsStore.import(importText);
			closeImport();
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
		reader.onload = () => { importText = String(reader.result ?? ''); };
		reader.readAsText(file);
		input.value = '';
	}

	const targetOptions = $derived([
		{ id: 'machine', label: 'All projects', detail: 'Installed in Clopen' },
		{ id: 'project', label: `Only ${project?.name ?? 'this project'}`, detail: 'Saved in the repository' }
	]);
</script>

<div class="space-y-5">
	{#if showHeader}
		<div>
			<h3 class="text-base font-bold text-slate-900 dark:text-slate-100 mb-1.5">Subagents</h3>
			<p class="text-sm text-slate-600 dark:text-slate-500">
				Specialists the agent can hand tasks to.
			</p>
		</div>
	{/if}

	<div class="flex items-center gap-2">
		<div class="relative flex-1 min-w-0">
			<Icon name="lucide:search" class="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400 pointer-events-none" />
			<input
				type="text"
				bind:value={filter}
				placeholder="Search subagents…"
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

	{#if rows.length === 0 && !filter.trim()}
		<div class="flex flex-col items-center gap-2 py-10 text-center">
			<Icon name="lucide:bot" class="w-8 h-8 text-slate-400" />
			<p class="text-sm text-slate-500 dark:text-slate-400">No subagents yet.</p>
		</div>
	{:else if rows.length === 0}
		<p class="text-sm text-slate-500 dark:text-slate-400 text-center py-6">No subagent matches "{filter}".</p>
	{:else}
		<div class="divide-y divide-slate-200 dark:divide-slate-800 border border-slate-200 dark:border-slate-800 rounded-xl bg-white dark:bg-slate-900 overflow-hidden">
			{#each rows as row (row.key)}
				{#if row.kind === 'machine'}
					<ItemRow
						name={row.name}
						description={row.description}
						enabled={row.subagent.enabled}
						busy={busyId === row.subagent.id}
						onToggle={() => onToggle(row.subagent)}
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
</div>

<!-- Editor -->
<Modal isOpen={editorOpen} onClose={closeEditor} title={editorMode === 'create' ? 'New subagent' : edReadOnly ? edName : 'Edit subagent'} size="lg">
	{#snippet children()}
		<div class="space-y-4 text-sm">
			{#if edReadOnly && editorItem}
				<p class="text-xs text-slate-500 dark:text-slate-400">
					From <code class="text-[11px]">{editorItem.path}</code> in this repository, which another tool owns. Copy it to <code class="text-[11px]">.agents/agents</code> to edit it here.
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
					artifactType="subagent"
					placeholder={'Describe the subagent, e.g. "reviews diffs for correctness bugs"'}
					onNavigateArtifacts={() => { closeEditor(); setActiveSection('artifacts'); }}
					onGenerated={(f) => {
						if (typeof f.name === 'string') edName = f.name;
						if (typeof f.description === 'string') edDescription = f.description;
						if (typeof f.tools === 'string' && f.tools.trim()) {
							edTools = f.tools;
							edToolsByEngine = { ...edToolsByEngine, 'claude-code': f.tools };
						}
						if (typeof f.body === 'string') edBody = f.body;
					}}
				/>

				<Input label="Name" required type="text" placeholder="e.g. Code Reviewer" bind:value={edName} />

				<div class="space-y-1">
					<Input label="When to hand it a task" required type="text" placeholder="e.g. Reviews a diff for bugs after a change" bind:value={edDescription} />
					<p class="text-[11px] text-slate-400">The main agent reads this to decide when to delegate.</p>
				</div>

				<div class="space-y-1">
					<p class="block text-sm font-semibold text-slate-700 dark:text-slate-300">Instructions</p>
					<textarea
						bind:value={edBody}
						rows="12"
						disabled={editorLoading}
						placeholder={'# Role\n\nHow this subagent should behave when it is handed a task.'}
						class="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg outline-none focus:ring-2 focus:ring-violet-500/20 focus:border-violet-600 transition-colors text-slate-900 dark:text-slate-100 placeholder-slate-400 resize-y disabled:opacity-50"
					></textarea>
				</div>

				<p class="flex items-center gap-1.5 text-[11px] text-slate-400" title={editorItem?.path ?? ''}>
					<Icon name="lucide:globe" class="w-3.5 h-3.5 shrink-0" />
					{scopeNote}
				</p>

				<MoreOptions bind:open={showMore}>
					{#if edTarget === 'machine'}
						<ArtifactModelField value={edModelByEngine} onChange={(v) => (edModelByEngine = v)} />
						<ArtifactToolsField value={edToolsByEngine} onChange={(v) => (edToolsByEngine = v)} />
					{:else}
						<div class="grid grid-cols-1 md:grid-cols-2 gap-3">
							<Input label="Tools" type="text" placeholder="e.g. Read, Grep (empty = all)" bind:value={edTools} />
							<Input label="Model" type="text" placeholder="e.g. sonnet (empty = same as chat)" bind:value={edModel} />
						</div>
					{/if}
				</MoreOptions>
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
<Modal isOpen={confirmDelete} onClose={() => (confirmDelete = false)} title="Delete subagent" size="sm">
	{#snippet children()}
		<p class="text-sm text-slate-600 dark:text-slate-300">
			Delete <span class="font-semibold text-slate-900 dark:text-slate-100">{edName}</span>?
			{edTarget === 'project' ? 'Its file is removed from the repository.' : 'It is removed from every engine.'} This can't be undone.
		</p>
	{/snippet}
	{#snippet footer()}
		<Button variant="ghost" onclick={() => (confirmDelete = false)}>Cancel</Button>
		<Button variant="danger" loading={deleting} onclick={runDelete}>Delete</Button>
	{/snippet}
</Modal>

<!-- Import -->
<Modal isOpen={importOpen} onClose={closeImport} title="Import subagent" size="lg">
	{#snippet children()}
		<div class="space-y-4 text-sm">
			<div class="flex items-center justify-between gap-2">
				<p class="text-xs text-slate-500 dark:text-slate-400">Paste a subagent Markdown file, or upload one.</p>
				<label class="inline-flex items-center gap-1.5 text-xs font-semibold text-violet-600 hover:text-violet-700 cursor-pointer">
					<Icon name="lucide:upload" class="w-3.5 h-3.5" />
					Upload file
					<input type="file" accept=".md,text/markdown,text/plain" class="hidden" onchange={onUploadFile} />
				</label>
			</div>
			<textarea
				bind:value={importText}
				rows="10"
				placeholder={'---\nname: code-reviewer\ndescription: Reviews diffs for bugs. Use after changes.\ntools: Read, Grep\n---\n\n# Role\n…'}
				class="w-full px-3 py-2 text-sm font-mono bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg outline-none focus:ring-2 focus:ring-violet-500/20 focus:border-violet-600 transition-colors text-slate-900 dark:text-slate-100 placeholder-slate-400 resize-y"
			></textarea>
			{#if importError}
				<p class="text-xs text-red-500">{importError}</p>
			{/if}
		</div>
	{/snippet}
	{#snippet footer()}
		<Button variant="ghost" onclick={closeImport}>Cancel</Button>
		<Button variant="primary" loading={importSaving} disabled={!importText.trim()} onclick={commitImport}>Import</Button>
	{/snippet}
</Modal>
