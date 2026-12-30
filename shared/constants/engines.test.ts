import { describe, expect, it } from 'bun:test';
import type { EngineModel } from '$shared/types/unified';
import { freeModelRank, getModelTags, pickDefaultModel, pickFreeModel } from './engines';

const NONE = { text: true, image: false, pdf: false, audio: false, video: false };

function model(id: string, input: Partial<typeof NONE>, reasoning = false, provider = 'p', cost = 0): EngineModel {
	return {
		engine: { type: 'opencode', provider, model: { id, name: id }, account: { id: 0, name: '' } },
		limit: { input: 0, output: 0 },
		modalities: { input: { ...NONE, ...input }, output: NONE },
		capabilities: { reasoning, tools: true, structuredOutput: false },
		cost: { input: cost, output: cost }
	};
}

/** One of OpenCode's own models. */
function builtin(id: string, cost = 0): EngineModel {
	return model(id, {}, false, 'opencode', cost);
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

describe('free models', () => {
	it('picks OpenCode\'s free models by family order, whichever is on offer', () => {
		const catalog = [builtin('big-pickle'), builtin('hy4-flash-free'), builtin('mimo-v2.6-flash-free'), builtin('muse-ember-1.1-free'), builtin('deepseek-v4.1-flash-free')];
		expect(pickDefaultModel(catalog)?.engine.model.id).toBe('deepseek-v4.1-flash-free');
		expect(pickDefaultModel(catalog.slice(0, 4))?.engine.model.id).toBe('muse-ember-1.1-free');
		expect(pickDefaultModel(catalog.slice(0, 3))?.engine.model.id).toBe('mimo-v2.6-flash-free');
		expect(pickDefaultModel(catalog.slice(0, 2))?.engine.model.id).toBe('hy4-flash-free');
		expect(pickDefaultModel(catalog.slice(0, 1))?.engine.model.id).toBe('big-pickle');
	});

	it('prefers a free model over a more capable paid one', () => {
		const paid = model('omni', { image: true, audio: true }, true, 'anthropic', 3);
		expect(pickDefaultModel([paid, builtin('big-pickle')])?.engine.model.id).toBe('big-pickle');
	});

	it('matches the family, not a version, and not a look-alike', () => {
		expect(freeModelRank(builtin('deepseek-v9-free'))).toBe(0);
		expect(freeModelRank(builtin('hy5-flash-free'))).toBe(-1);
		expect(freeModelRank(builtin('mimosa-free'))).toBe(-1);
	});

	it('counts only OpenCode\'s own models at no cost', () => {
		expect(freeModelRank(model('deepseek-v4-flash', {}, false, 'alibaba', 0))).toBe(-1);
		expect(freeModelRank(builtin('deepseek-v4.1-flash', 0.3))).toBe(-1);
	});

	it('falls back to the most capable model when no free family is on offer', () => {
		const picked = pickDefaultModel([builtin('tidepool-alpha-free'), model('vision', { image: true })]);
		expect(picked?.engine.model.id).toBe('vision');
	});

	it('never stands in a paid model for the free one', () => {
		expect(pickFreeModel([model('vision', { image: true }), builtin('deepseek-v4.1-flash', 0.3)])).toBeUndefined();
		expect(pickFreeModel([model('vision', { image: true }), builtin('big-pickle')])?.engine.model.id).toBe('big-pickle');
	});
});
