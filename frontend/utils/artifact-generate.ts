/**
 * Client helper for AI-authoring an artifact from a purpose sentence. Resolves
 * which model to use (Settings → Models → Library) and calls the `artifacts:generate` endpoint.
 */

import ws from '$frontend/utils/ws';
import { projectState } from '$frontend/stores/core/projects.svelte';
import { resolveJobModel, GENERATION_TIMEOUT_MS } from '$frontend/stores/features/model-jobs.svelte';

export type GeneratableArtifactType = 'skill' | 'command' | 'subagent' | 'instruction';

/** Generate a draft artifact; returns a loose bag of fields for the editor to prefill. */
export async function generateArtifactDraft(
	artifactType: GeneratableArtifactType,
	purpose: string
): Promise<Record<string, unknown>> {
	const { engine, providerSlug, modelId } = await resolveJobModel('library');

	const result = await ws.http('artifacts:generate', {
		artifactType,
		purpose,
		engine,
		providerSlug,
		modelId,
		projectId: projectState.currentProject?.id
	}, GENERATION_TIMEOUT_MS);
	return result.fields;
}
