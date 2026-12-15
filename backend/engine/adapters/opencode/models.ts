/**
 * Open Code dynamic model discovery.
 *
 * Open Code 2 builds its catalog from models.dev plus whatever Clopen configured,
 * and keeps it current on its own: it refreshes models.dev in the background and
 * announces every change with `model.updated`. So the list is always read live
 * from the host, never cached here and never replaced by a stand-in.
 *
 * The one moment it is legitimately empty is right after a location boots — the
 * catalog loads asynchronously, about a second later. That is waited out
 * (bounded) rather than reported as "no models"; an empty list that survives the
 * wait is a real failure and is thrown with the reason, so the picker can say
 * what went wrong and offer a retry instead of showing a list that is wrong.
 *
 * (Open Code 1 computed the catalog once per server start, so a long-running
 * server kept offering free models that had since been retired — every one of
 * them then failed as "model not available" until Clopen restarted.)
 */

import type { EngineModel, ReasoningControl } from '$shared/types/unified';
import type { ModelInfo } from '@opencode/client';
import { toReasoningOptions } from '$shared/constants/engines';
import { debug } from '$shared/utils/logger';
import { ensureHost, markLocationBooted, modelLocation, waitForHostEvent } from './host';

/** How long a freshly booted location gets to load its catalog. */
const CATALOG_WAIT_MS = 15_000;

/**
 * The AI SDK package whose attachment behaviour a model's provider shares.
 *
 * Open Code 2 talks to providers through its own implementations
 * (`@opencode/ai/providers/<name>`), or through an AI SDK package written as
 * `aisdk:<package>`. Clopen decides which files reach a model inline from a table
 * keyed by AI SDK package (shared/utils/attachment-delivery.ts); the native
 * implementations follow the same provider APIs, so they map to the package of
 * the same name.
 */
export function attachmentTransport(pkg: string | undefined): string | undefined {
	if (!pkg) return undefined;
	if (pkg.startsWith('aisdk:')) return pkg.slice('aisdk:'.length);
	const native = /^@opencode\/ai\/providers\/(.+)$/.exec(pkg);
	if (!native) return pkg;
	const name = native[1];
	if (name.startsWith('google-vertex')) return name === 'google-vertex-messages' ? '@ai-sdk/google-vertex/anthropic' : '@ai-sdk/google-vertex';
	if (name === 'openai-compatible-responses') return '@ai-sdk/openai';
	return `@ai-sdk/${name}`;
}

/**
 * A model's reasoning variants as a picker control. Open Code 2 expresses
 * reasoning effort as named model variants (`low`, `medium`, `high`, …) chosen
 * per session; a model without variants has no knob.
 */
function reasoningControl(model: ModelInfo): ReasoningControl | undefined {
	const ids = model.variants.map(variant => variant.id).filter(id => id && id !== 'default');
	if (ids.length === 0) return undefined;
	return {
		levels: toReasoningOptions(ids),
		default: ids.includes('medium') ? 'medium' : ids[0]
	};
}

function hasInput(model: ModelInfo, kind: string): boolean {
	return model.capabilities.input.includes(kind);
}

function hasOutput(model: ModelInfo, kind: string): boolean {
	return model.capabilities.output.includes(kind);
}

export function toEngineModel(model: ModelInfo): EngineModel {
	const control = reasoningControl(model);
	const cost = model.cost[0];
	const transport = attachmentTransport(model.package);
	return {
		engine: {
			type: 'opencode',
			provider: model.providerID,
			model: { id: model.id, name: model.name },
			account: { id: 0, name: '' }
		},
		...(transport && { transport }),
		limit: {
			input: model.limit.input ?? model.limit.context,
			output: model.limit.output
		},
		modalities: {
			input: {
				text: hasInput(model, 'text'),
				image: hasInput(model, 'image'),
				audio: hasInput(model, 'audio'),
				video: hasInput(model, 'video'),
				pdf: hasInput(model, 'pdf')
			},
			output: {
				text: hasOutput(model, 'text'),
				image: hasOutput(model, 'image'),
				audio: hasOutput(model, 'audio'),
				video: hasOutput(model, 'video'),
				pdf: hasOutput(model, 'pdf')
			}
		},
		capabilities: {
			reasoning: !!control || !!model.compatibility?.reasoningField,
			tools: model.capabilities.tools,
			structuredOutput: true,
			...(control && { reasoningControl: control })
		},
		cost: {
			input: cost?.input ?? 0,
			output: cost?.output ?? 0
		}
	};
}

/** Chat models the host offers right now. */
async function listChatModels(): Promise<ModelInfo[]> {
	const host = await ensureHost();
	const result = await host.model.list({ location: modelLocation(), types: ['chat'] });
	// Listing boots the location; a later config change must now reach it.
	markLocationBooted(modelLocation().directory);
	return result.data.filter(model => model.enabled && model.status !== 'deprecated');
}

/**
 * The live catalog. Waits for a freshly booted location to load it; throws —
 * with the host's own reason when it has one — when it stays empty.
 */
export async function fetchOpenCodeModels(): Promise<EngineModel[]> {
	let models = await listChatModels();
	if (models.length === 0) {
		const deadline = Date.now() + CATALOG_WAIT_MS;
		while (models.length === 0 && Date.now() < deadline) {
			await waitForHostEvent(
				event => event.type === 'model.updated' || event.type === 'models-dev.refreshed',
				deadline - Date.now()
			);
			models = await listChatModels();
		}
	}
	if (models.length === 0) {
		throw new Error(
			'Open Code could not load its model list. Check the network connection and the providers in ' +
			'Settings → Engines → Open Code, then try again.'
		);
	}
	debug.log('engine', `Open Code offers ${models.length} models`);
	return models.map(toEngineModel);
}

/** The variant to run a model with, when the chosen effort is one it offers. */
export async function resolveVariant(providerId: string, modelId: string, effort: string | undefined): Promise<string | undefined> {
	if (!effort) return undefined;
	const models = await listChatModels();
	const model = models.find(entry => entry.providerID === providerId && entry.id === modelId);
	return model?.variants.some(variant => variant.id === effort) ? effort : undefined;
}
