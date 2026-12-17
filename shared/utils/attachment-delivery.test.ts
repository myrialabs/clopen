/**
 * The inline rule: the model accepts the kind AND the engine carries it there.
 * The OpenCode rows were measured against OpenCode 1.18 with each AI SDK
 * package pointed at a local endpoint that recorded what it sent.
 */

import { describe, expect, it } from 'bun:test';
import type { EngineModel, EngineType } from '$shared/types/unified';
import { MAX_INLINE_ATTACHMENT_BYTES } from '$shared/constants/attachments';
import { deliversInline, seesImages } from './attachment-delivery';

const OMNI = { text: true, image: true, pdf: true, audio: true, video: true };
const TEXT_ONLY = { text: true, image: false, pdf: false, audio: false, video: false };

function model(engine: EngineType, input = OMNI, transport?: string): EngineModel {
	return {
		engine: { type: engine, provider: 'p', model: { id: 'm', name: 'm' }, account: { id: 0, name: '' } },
		...(transport && { transport }),
		limit: { input: 0, output: 0 },
		modalities: { input, output: TEXT_ONLY },
		capabilities: { reasoning: false, tools: true, structuredOutput: false },
		cost: { input: 0, output: 0 }
	};
}

const inline = (engine: EngineType, mediaType: string, transport?: string, input = OMNI) =>
	deliversInline(engine, model(engine, input, transport), mediaType, 1024);

describe('deliversInline', () => {
	it('needs the model to accept the kind', () => {
		expect(inline('claude-code', 'image/png')).toBe(true);
		expect(inline('claude-code', 'image/png', undefined, TEXT_ONLY)).toBe(false);
	});

	it('needs the engine to carry it', () => {
		expect(inline('claude-code', 'application/pdf')).toBe(true);
		expect(inline('codex', 'application/pdf')).toBe(false);
		expect(inline('grok-build', 'image/png')).toBe(true);
		expect(inline('qwen', 'image/png')).toBe(false);
		expect(inline('claude-code', 'audio/mpeg')).toBe(false);
	});

	it('follows the AI SDK package behind an OpenCode model', () => {
		expect(inline('opencode', 'audio/mpeg', '@ai-sdk/openai-compatible')).toBe(true);
		expect(inline('opencode', 'video/mp4', '@ai-sdk/openai-compatible')).toBe(false);
		expect(inline('opencode', 'audio/mpeg', '@ai-sdk/openai')).toBe(false);
		expect(inline('opencode', 'video/mp4', '@ai-sdk/google')).toBe(true);
		expect(inline('opencode', 'video/mp4', '@openrouter/ai-sdk-provider')).toBe(true);
		expect(inline('opencode', 'application/pdf', '@ai-sdk/groq')).toBe(false);
		// Packages that drop parts without a word carry nothing.
		expect(inline('opencode', 'image/png', '@ai-sdk/deepseek')).toBe(false);
		expect(inline('opencode', 'image/png', '@ai-sdk/cohere')).toBe(false);
		expect(inline('opencode', 'audio/mpeg', '@ai-sdk/perplexity')).toBe(false);
		// An unmeasured package: images only.
		expect(inline('opencode', 'image/png', 'some-provider')).toBe(true);
		expect(inline('opencode', 'application/pdf', 'some-provider')).toBe(false);
	});

	it('never takes a file with no inline form, or one past the inline limit', () => {
		expect(inline('opencode', 'text/csv', '@ai-sdk/google')).toBe(false);
		expect(inline('opencode', 'application/zip', '@ai-sdk/google')).toBe(false);
		expect(deliversInline('claude-code', model('claude-code'), 'image/png', MAX_INLINE_ATTACHMENT_BYTES + 1)).toBe(false);
	});

	it('treats an unknown model as one that sees images and PDFs', () => {
		expect(deliversInline('claude-code', undefined, 'application/pdf', 10)).toBe(true);
		expect(deliversInline('opencode', undefined, 'audio/mpeg', 10)).toBe(false);
	});
});

describe('seesImages', () => {
	it('reads the model, whatever path the image takes', () => {
		expect(seesImages(model('qwen'))).toBe(true);
		expect(seesImages(model('claude-code', TEXT_ONLY))).toBe(false);
		expect(seesImages(undefined)).toBe(true);
	});
});
