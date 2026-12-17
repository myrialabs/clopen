/**
 * Grok Build dynamic model discovery.
 *
 * `Cursor.models.list({ apiKey })` returns the models available to the
 * authenticated key (e.g. `composer-2.5`). We translate each into an
 * `EngineModel`. Returns `[]` on any failure (no account, bad key, network) —
 * the shared dynamic-catalog contract (the picker renders empty rather than a
 * stale list; mirrors OpenCode/Qwen/Cline).
 *
 * Per-model parameter variants (e.g. a `fast` toggle) are not surfaced yet — the
 * base model id is exposed and the SDK resolves the default variant.
 *
 * `Cursor.models.list()` is a cloud endpoint that 403s with `plan_required` for
 * free-tier keys. Rather than strand those users with an empty picker, we fall
 * back to a small static catalog of known Grok Build models when the listing is
 * unavailable (empty or errored). Only a missing account/key returns `[]`.
 */

import type { ModelListItem, ModelParameterDefinition } from '@cursor/sdk';
import type { EngineModel, ReasoningControl } from '$shared/types/unified';
import { reasoningLevelLabel } from '$shared/constants/engines';
import { debug } from '$shared/utils/logger';
import { loadEngineSdk } from '$backend/engine/sdk-loader';
import { getActiveGrokBuildAccount, parseGrokBuildCredential } from './credential';

/** Known Grok Build model ids used when `Cursor.models.list()` is unavailable. */
const GROK_BUILD_FALLBACK_MODEL_IDS = ['composer-2.5'];

export async function fetchGrokBuildModels(): Promise<EngineModel[]> {
	const account = getActiveGrokBuildAccount();
	if (!account) return [];
	const apiKey = parseGrokBuildCredential(account.credential)?.apiKey;
	if (!apiKey) return [];

	try {
		const { Cursor } = await loadEngineSdk<typeof import('@cursor/sdk')>('grok-build', '@cursor/sdk');
		const models = await Cursor.models.list({ apiKey });
		if (models.length) {
			debug.log('engine', `Grok Build getAvailableModels: ${models.length} models`);
			return models.map(m => makeModel(m.id, m.displayName || m.id, m));
		}
		debug.warn('engine', 'Grok Build models.list returned empty — using fallback catalog');
	} catch (error) {
		debug.warn('engine', `Grok Build model discovery failed (${error instanceof Error ? error.message : String(error)}) — using fallback catalog`);
	}
	return GROK_BUILD_FALLBACK_MODEL_IDS.map(id => makeModel(id, id));
}

/**
 * Grok Build exposes reasoning as a per-model `ModelParameterDefinition` (a
 * dropdown of values) selected via `ModelSelection.params`. We surface it as a
 * reasoning control when a model advertises a parameter whose id looks like a
 * reasoning/thinking/effort toggle. The option `value` encodes the parameter id
 * as `"<paramId>::<value>"` so the stream adapter can rebuild the params entry
 * without re-fetching the catalog. Best-effort — absent when no such parameter.
 */
function buildGrokBuildReasoningControl(item?: ModelListItem): ReasoningControl | undefined {
	const params = item?.parameters;
	if (!params?.length) return undefined;
	const param: ModelParameterDefinition | undefined = params.find(p => /reason|think|effort/i.test(p.id));
	if (!param || !param.values?.length) return undefined;
	const levels = param.values.map(v => ({
		value: `${param.id}::${v.value}`,
		label: v.displayName ?? reasoningLevelLabel(v.value),
	}));
	return { levels, default: levels[0].value };
}

function makeModel(id: string, name: string, item?: ModelListItem): EngineModel {
	const reasoningControl = buildGrokBuildReasoningControl(item);
	return {
		engine: {
			type: 'grok-build',
			provider: 'grok-build',
			model: { id, name },
			account: { id: 0, name: '' },
		},
		// Grok Build's models.list() does NOT report a context window; leave 0 so the
		// UI shows "unknown" (a "?") rather than a fabricated/hardcoded max.
		limit: { input: 0, output: 0 },
		modalities: {
			input: { text: true, image: true, audio: false, video: false, pdf: false },
			output: { text: true, image: false, audio: false, video: false, pdf: false },
		},
		capabilities: {
			reasoning: true,
			tools: true,
			structuredOutput: false,
			...(reasoningControl && { reasoningControl }),
		},
		cost: { input: 0, output: 0 },
	};
}
