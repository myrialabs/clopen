import { describe, expect, it } from 'bun:test';
import type { EngineModel } from '$shared/types/unified';
import { getModelTags, pickDefaultModel } from './engines';

const NONE = { text: true, image: false, pdf: false, audio: false, video: false };

function model(id: string, input: Partial<typeof NONE>, reasoning = false): EngineModel {
	return {
		engine: { type: 'opencode', provider: 'p', model: { id, name: id }, account: { id: 0, name: '' } },
		limit: { input: 0, output: 0 },
		modalities: { input: { ...NONE, ...input }, output: NONE },
		capabilities: { reasoning, tools: true, structuredOutput: false },
		cost: { input: 0, output: 0 }
	};
}

describe('getModelTags', () => {
	it('shows only what no tool makes up for: reasoning and vision', () => {
		expect(getModelTags(model('omni', { image: true, pdf: true, audio: true, video: true }, true))).toEqual(['Reasoning', 'Vision']);
		expect(getModelTags(model('listener', { audio: true, video: true }))).toEqual([]);
	});
});

describe('pickDefaultModel', () => {
	it('still counts every input the model takes, not just the badges', () => {
		const picked = pickDefaultModel([model('vision', { image: true }), model('omni', { image: true, audio: true, video: true })]);
		expect(picked?.engine.model.id).toBe('omni');
	});

	it('keeps the earlier model on a tie', () => {
		expect(pickDefaultModel([model('a', {}), model('b', {})])?.engine.model.id).toBe('a');
	});
});
