import { describe, expect, it } from 'bun:test';
import type { CommitGeneratorSettings, JobModelSettings } from '$shared/types/stores/settings';
import { restoreJobModels } from './job-model-settings';

const unpicked: JobModelSettings = { useCustomModel: false, fallback: 'free', engine: 'opencode', provider: '', modelId: '', modelName: '' };
const defaults = {
	commitGenerator: { ...unpicked, format: 'single-line', branchSeparator: '/' } as CommitGeneratorSettings,
	artifactGenerator: unpicked
};

describe('restoreJobModels', () => {
	it('keeps settings from before the free model was a choice on the chat model', () => {
		const { fallback: _, ...old } = defaults.commitGenerator;
		const restored = restoreJobModels(defaults, { commitGenerator: { ...old, format: 'multi-line' } });
		expect(restored.commitGenerator.fallback).toBe('chat');
		expect(restored.commitGenerator.format).toBe('multi-line');
		expect(restored.artifactGenerator?.fallback).toBe('chat');
	});

	it('keeps a saved choice', () => {
		const restored = restoreJobModels(defaults, defaults);
		expect(restored.commitGenerator.fallback).toBe('free');
		expect(restored.artifactGenerator?.fallback).toBe('free');
	});

	it('keeps a model picked for the job', () => {
		const picked: JobModelSettings = { useCustomModel: true, engine: 'claude-code', provider: 'anthropic', modelId: 'opus', modelName: 'Opus' };
		expect(restoreJobModels(defaults, { artifactGenerator: picked }).artifactGenerator).toEqual({ ...picked, fallback: 'chat' });
	});
});
