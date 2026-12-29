/**
 * Every job a model does in Clopen, and which model does it.
 *
 * The one list Settings → Models is drawn from, and the one place a job's choice
 * is read, saved and turned into the model a request names. A new job is an entry
 * here, never a picker of its own on another page; other pages only say which
 * model a job uses and link to its row (`ModelJobLink`).
 */

import { modelStore } from './models.svelte';
import { memoryGraphStore } from './memory-graph.svelte';
import { settings, updateSettings } from './settings.svelte';
import { pickFreeModel } from '$shared/constants/engines';
import type { JobModelSettings } from '$shared/types/stores/settings';
import type { EngineModel, EngineType } from '$shared/types/unified';

export type ModelJob = 'chat' | 'commits' | 'library' | 'memory';
/** The free model, whatever the chat uses, or a model picked for the job. */
export type JobSource = 'free' | 'chat' | 'own';
/** The jobs a request is made for from here; the server runs memory by itself. */
type RequestJob = 'commits' | 'library';

export interface ModelRef {
	engine: EngineType;
	provider: string;
	modelId: string;
	modelName: string;
}

export interface ModelJobInfo {
	id: ModelJob;
	label: string;
	description: string;
	sources: JobSource[];
}

export const MODEL_JOBS: ModelJobInfo[] = [
	{ id: 'chat', label: 'Chat', description: 'New chats start with it. Change it per chat in the chat box.', sources: ['free', 'own'] },
	{ id: 'commits', label: 'Commit messages', description: 'Also branch names and pull request drafts.', sources: ['free', 'chat', 'own'] },
	{ id: 'library', label: 'Library', description: 'Writes skills, subagents and instructions for you.', sources: ['free', 'chat', 'own'] },
	{ id: 'memory', label: 'Memory', description: 'Notes what is worth remembering after each chat.', sources: ['free', 'own'] }
];

export function jobInfo(job: ModelJob): ModelJobInfo {
	return MODEL_JOBS.find((entry) => entry.id === job)!;
}

/**
 * Request budget for a call that runs a real model turn.
 *
 * The WS default is 30 seconds, which a reasoning model routinely exceeds on a
 * large diff or a detailed artifact. The server kept working and eventually
 * answered, but the client had already given up with "Request timeout:
 * artifacts:generate (30000ms)" — the one outcome worse than a plain failure,
 * because nothing tells the user the work actually succeeded.
 *
 * A long budget rather than none, for the reason the deployments store gives:
 * an unbounded call can't tell "still thinking" from "this socket will never
 * answer", and leaves a dialog spinning with no way out but a reload.
 */
export const GENERATION_TIMEOUT_MS = 3 * 60 * 1000;

export function toModelRef(model: EngineModel): ModelRef {
	return {
		engine: model.engine.type,
		provider: model.engine.provider,
		modelId: model.engine.model.id,
		modelName: model.engine.model.name
	};
}

/** The free model on offer, once OpenCode's catalog is loaded. */
export function freeModel(): ModelRef | null {
	const model = pickFreeModel(modelStore.getByEngine('opencode'));
	return model ? toModelRef(model) : null;
}

function chatModel(): ModelRef | null {
	if (!settings.selectedModelId) return null;
	return {
		engine: settings.selectedEngine,
		provider: settings.selectedProvider,
		modelId: settings.selectedModelId,
		modelName: settings.selectedModelName || settings.selectedModelId
	};
}

function memoryModel(): ModelRef | null {
	const saved = memoryGraphStore.config?.model;
	if (!saved?.modelId) return null;
	const engine = saved.engine as EngineType;
	// Memory keeps only the id; the name comes from the engine's catalog.
	const name = modelStore.getForEngine(engine, saved.modelId)?.engine.model.name;
	return { engine, provider: saved.providerSlug ?? '', modelId: saved.modelId, modelName: name ?? saved.modelId };
}

function requestSettings(job: RequestJob): JobModelSettings | undefined {
	return job === 'commits' ? settings.commitGenerator : settings.artifactGenerator;
}

function saveRequestSettings(job: RequestJob, patch: Partial<JobModelSettings>): void {
	if (job === 'commits') {
		updateSettings({ commitGenerator: { ...settings.commitGenerator, ...patch } });
		return;
	}
	const base = settings.artifactGenerator ?? { useCustomModel: false, engine: settings.selectedEngine, provider: '', modelId: '', modelName: '' };
	updateSettings({ artifactGenerator: { ...base, ...patch } });
}

/** Chat and memory always hold one model, so being on the free one is told by which model it is. */
function heldSource(held: ModelRef | null): JobSource {
	const free = freeModel();
	return !held || (free && held.engine === free.engine && held.modelId === free.modelId) ? 'free' : 'own';
}

export function jobSource(job: ModelJob): JobSource {
	if (job === 'chat') return heldSource(chatModel());
	if (job === 'memory') return heldSource(memoryModel());
	const saved = requestSettings(job);
	if (saved?.useCustomModel) return 'own';
	return saved?.fallback ?? 'chat';
}

/** The model a job runs on now, or null while it is not known (no catalog yet, nothing picked). */
export function jobModel(job: ModelJob): ModelRef | null {
	if (job === 'chat') return chatModel() ?? freeModel();
	if (job === 'memory') return memoryModel() ?? freeModel();
	const source = jobSource(job);
	if (source === 'free') return freeModel();
	if (source === 'chat') return chatModel() ?? freeModel();
	const { engine, provider, modelId, modelName } = requestSettings(job)!;
	return modelId ? { engine, provider, modelId, modelName: modelName || modelId } : null;
}

/** Load what the jobs' models are named from. */
export async function loadJobModels(): Promise<void> {
	const [config] = await Promise.all([memoryGraphStore.fetchConfig(), modelStore.fetchModels('opencode')]);
	if (config?.model && config.model.engine !== 'opencode') await modelStore.fetchModels(config.model.engine as EngineType);
}

/** Give a job a model of its own. */
export async function saveJobModel(job: ModelJob, model: ModelRef): Promise<void> {
	if (job === 'memory') {
		await memoryGraphStore.saveConfig({
			model: { engine: model.engine, modelId: model.modelId, ...(model.provider && { providerSlug: model.provider }) }
		});
		return;
	}
	if (job === 'chat') {
		updateSettings({
			selectedEngine: model.engine,
			selectedProvider: model.provider,
			selectedModelId: model.modelId,
			selectedModelName: model.modelName,
			engineModelMemory: {
				...settings.engineModelMemory,
				[model.engine]: { provider: model.provider, id: model.modelId, name: model.modelName }
			}
		});
		return;
	}
	saveRequestSettings(job, { useCustomModel: true, ...model });
}

/** Put a job on the free model or on the chat's. */
export async function saveJobFallback(job: ModelJob, source: 'free' | 'chat'): Promise<void> {
	if (job === 'commits' || job === 'library') {
		saveRequestSettings(job, { useCustomModel: false, fallback: source });
		return;
	}
	await saveJobModel(job, await requireFreeModel());
}

async function requireFreeModel(): Promise<ModelRef> {
	await modelStore.fetchModels('opencode');
	const free = freeModel();
	if (free) return free;
	const reason = modelStore.getError('opencode');
	throw new Error(`The free model is not available${reason ? `: ${reason}` : ' right now.'} You can choose another model in Settings → Models.`);
}

/**
 * The model a request for a job names. Fails, instead of quietly using another
 * model, when there is none: the next one in line may cost money.
 */
export async function resolveJobModel(job: RequestJob): Promise<{ engine: EngineType; providerSlug: string; modelId: string }> {
	const model = jobSource(job) === 'free' ? await requireFreeModel() : jobModel(job);
	if (!model) throw new Error(`No model is selected for ${jobInfo(job).label}. Choose one in Settings → Models.`);
	return { engine: model.engine, providerSlug: model.provider, modelId: model.modelId };
}
