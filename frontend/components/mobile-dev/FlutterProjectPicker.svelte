<script lang="ts">
	import { onMount } from 'svelte';
	import Icon from '$frontend/components/common/display/Icon.svelte';
	import PathBrowser from '$frontend/components/common/form/PathBrowser.svelte';
	import { projectState } from '$frontend/stores/core/projects.svelte';
	import { mobileDevState, setMobileDevProjectTarget } from '$frontend/stores/features/mobile-dev.svelte';
	import ws from '$frontend/utils/ws';
	import type { MobileFlutterProjectScan } from '$shared/types/mobile-dev';
	interface Props {
		projectScan: MobileFlutterProjectScan | null;
		isScanningProject: boolean;
		selectedAvd: string;
		onTargetChange: () => void;
	}
	let {
		projectScan = $bindable(null),
		isScanningProject = $bindable(false),
		selectedAvd,
		onTargetChange
	}: Props = $props();
	let selectedProjectId = $state('');
	let projectScanPath = $state('');
	let projectScanError = $state('');
	let projectPathPickerOpen = $state(false);
	let projectScanRequest = 0;
	const scannableProjects = $derived(
		projectState.projects.filter((project) => project.kind !== 'home' && !project.missing)
	);
	const selectedProjectPath = $derived(
		(projectState.currentProject?.id === selectedProjectId ? projectState.currentProject.path : null) ??
			projectState.projects.find((project) => project.id === selectedProjectId)?.path ??
			projectState.currentProject?.path ??
			''
	);
	const selectedFolderName = $derived.by(() => {
		const selectedPath = projectScanPath.replace(/\\/g, '/').replace(/\/+$/, '');
		if (!selectedPath) return '';
		const candidates = [
			...projectState.projects.filter((project) => !project.missing),
			...(projectState.currentProject ? [projectState.currentProject] : [])
		].map((project) => ({
			name: project.name,
			path: project.path.replace(/\\/g, '/').replace(/\/+$/, '')
		}));
		const insensitive = /^[A-Za-z]:/.test(selectedPath);
		const normalize = (path: string) => (insensitive ? path.toLowerCase() : path);
		const owner = candidates
			.filter(({ path }) => {
				const root = normalize(path);
				const target = normalize(selectedPath);
				return target === root || target.startsWith(`${root}/`);
			})
			.sort((left, right) => right.path.length - left.path.length)[0];
		if (owner) {
			const relativePath = selectedPath.slice(owner.path.length).replace(/^\/+/, '');
			return relativePath ? `${owner.name} > ${relativePath.split('/').join(' > ')}` : owner.name;
		}
		const parts = selectedPath.split('/').filter(Boolean);
		return parts.length > 1 ? `${parts.at(-2)} > ${parts.at(-1)}` : (parts[0] ?? selectedPath);
	});
	async function scanProject(projectId = selectedProjectId, path = projectScanPath): Promise<void> {
		if (!projectId && !path) {
			const savedTarget = mobileDevState.projectTarget;
			path = savedTarget.folderPath;
			projectId =
				savedTarget.projectId && scannableProjects.some((project) => project.id === savedTarget.projectId)
					? savedTarget.projectId
					: '';
			if (!projectId && !path) {
				const activeProject = projectState.currentProject;
				projectId =
					activeProject?.kind !== 'home' && activeProject && !activeProject.missing
						? activeProject.id
						: (scannableProjects[0]?.id ?? '');
				if (projectId) setMobileDevProjectTarget(projectId, '', selectedAvd);
			}
			selectedProjectId = path ? '' : projectId;
			projectScanPath = path;
			if (!projectId && !path) {
				projectScan = null;
				projectScanError = '';
				return;
			}
		}
		const currentRequest = ++projectScanRequest;
		isScanningProject = true;
		projectScan = null;
		projectScanError = '';
		try {
			const result = path
				? await ws.http('mobile-dev:scan-project', { path })
				: await ws.http('mobile-dev:scan-project', { projectId });
			if (currentRequest === projectScanRequest) {
				projectScan = result;
				if (
					mobileDevState.projectTarget.makeTarget &&
					!result.makeTargets.includes(mobileDevState.projectTarget.makeTarget)
				) {
					setMobileDevProjectTarget(result.projectId, path, selectedAvd, mobileDevState.projectTarget.runArguments, '');
					onTargetChange();
				}
			}
		} catch (cause) {
			if (currentRequest === projectScanRequest) {
				projectScan = null;
				projectScanError = cause instanceof Error ? cause.message : String(cause);
			}
		} finally {
			if (currentRequest === projectScanRequest) isScanningProject = false;
		}
	}

	onMount(() => {
		const saved = mobileDevState.projectTarget;
		projectScanPath = saved.folderPath;
		selectedProjectId =
			!saved.folderPath && saved.projectId && scannableProjects.some((project) => project.id === saved.projectId)
				? saved.projectId
				: '';
		void scanProject(selectedProjectId, projectScanPath);
		return () => {
			projectScanRequest++;
		};
	});
</script>

<section aria-labelledby="mobile-dev-project-heading" class="rounded-xl border border-slate-200 dark:border-slate-700/50 bg-white dark:bg-slate-800/50 p-4 space-y-3">
	<div>
		<h3 id="mobile-dev-project-heading" class="text-sm font-semibold text-slate-900 dark:text-slate-100">Project to run</h3>
		<p class="mt-1 text-xs leading-5 text-slate-500 dark:text-slate-400">
			Choose a Flutter project, then run it on the selected emulator.
		</p>
	</div>
	<div class="flex flex-col sm:flex-row gap-2">
		<label class="sr-only" for="mobile-dev-project">Project to scan</label>
		<select
			id="mobile-dev-project"
			class="min-w-0 flex-1 h-10 px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-sm text-slate-800 dark:text-slate-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500 disabled:opacity-60"
			bind:value={selectedProjectId}
			disabled={scannableProjects.length === 0 || isScanningProject}
			onchange={(event) => {
				const projectId = event.currentTarget.value;
				selectedProjectId = projectId;
				projectScanPath = '';

				setMobileDevProjectTarget(projectId, '', selectedAvd, '', '');
				onTargetChange();
				void scanProject(projectId, '');
			}}
		>
			{#if projectScanPath}
				<option value="">{selectedFolderName}</option>
			{:else if scannableProjects.length === 0}
				<option value="">No workspace projects</option>
			{:else if !selectedProjectId}
				<option value="" disabled>Select a project</option>
			{/if}
			{#each scannableProjects as project (project.id)}
				<option value={project.id}>{project.name}</option>
			{/each}
		</select>
		<button
			type="button"
			class="h-10 px-3 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-medium text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500"
			onclick={() => (projectPathPickerOpen = true)}
			disabled={isScanningProject}
		>
			Choose folder
		</button>
		<button
			type="button"
			class="inline-flex items-center justify-center gap-1.5 h-10 px-3 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-medium text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500"
			onclick={() => void scanProject()}
			disabled={(!selectedProjectId && !projectScanPath && !mobileDevState.projectTarget.projectId && !mobileDevState.projectTarget.folderPath && scannableProjects.length === 0) || isScanningProject}
			title="Rescan selected project"
		>
			<Icon name="lucide:refresh-cw" class={`w-3.5 h-3.5 ${isScanningProject ? 'animate-spin' : ''}`} />
			{isScanningProject ? 'Scanning…' : 'Scan project'}
		</button>
	</div>
	{#if projectScanError}
		<p class="text-xs text-rose-600 dark:text-rose-400" role="alert">{projectScanError}</p>
	{:else if isScanningProject}
		<p class="text-xs text-slate-500 dark:text-slate-400" role="status">Reading project configuration…</p>
	{:else if projectScan?.isFlutterProject}
		<p class="text-xs leading-5 text-slate-500 dark:text-slate-400">
			Flutter: <code class="font-mono">{projectScan.flutterConstraint ?? 'not specified'}</code> · Dart: <code class="font-mono">{projectScan.dartConstraint ?? 'not specified'}</code>
		</p>
	{:else if projectScan && !projectScan.isFlutterProject}
		<p class="text-xs text-slate-500 dark:text-slate-400">No Flutter project found in {projectScan.projectName}. Select another workspace project or folder.</p>
	{/if}
</section>
<PathBrowser
	bind:isOpen={projectPathPickerOpen}
	onClose={() => (projectPathPickerOpen = false)}
	onSelect={(path) => {
		projectPathPickerOpen = false;
		selectedProjectId = '';
		projectScanPath = path;
		setMobileDevProjectTarget(null, path, selectedAvd, '', '');
		onTargetChange();
		void scanProject('', path);
	}}
	title="Choose a Flutter project folder"
	confirmText="Scan folder"
	initialPath={selectedProjectPath}
	mode="directory"
	allowFolderActions={false}
/>
