import { describe, expect, test } from 'bun:test';

import { mergeAdjacentTextParts } from './prompt-parts';

describe('mergeAdjacentTextParts', () => {
	test('joins Clopen context and the user text into one part', () => {
		// Cloudflare's gpt-oss rejects a message with two text items (400 "oneOf at '/' not met").
		const parts: Array<{ type: string; text?: string; url?: string }> = [
			{ type: 'text', text: '<clopen-memory>…</clopen-memory>' },
			{ type: 'text', text: 'what is this?' },
		];
		mergeAdjacentTextParts(parts);
		expect(parts).toEqual([{ type: 'text', text: '<clopen-memory>…</clopen-memory>\n\nwhat is this?' }]);
	});

	test('keeps files where they are and text around them apart', () => {
		const parts: Array<{ type: string; text?: string; url?: string }> = [
			{ type: 'text', text: 'a' },
			{ type: 'text', text: 'b' },
			{ type: 'file', url: 'data:image/png;base64,x' },
			{ type: 'text', text: 'c' },
			{ type: 'text', text: '' },
		];
		mergeAdjacentTextParts(parts);
		expect(parts).toEqual([
			{ type: 'text', text: 'a\n\nb' },
			{ type: 'file', url: 'data:image/png;base64,x' },
			{ type: 'text', text: 'c' },
		]);
	});
});

describe('Qwen user message', () => {
	test('context and the user text reach the SDK as one string', async () => {
		const { toSdkUserMessage } = await import('./qwen/message-converter');
		const sdk = toSdkUserMessage({
			type: 'user',
			createdAt: new Date(0).toISOString(),
			messageId: 'm1',
			sessionId: 's1',
			parent: { messageId: null, sessionId: null, toolUseId: null },
			content: [{ type: 'text', text: '<clopen-memory>…</clopen-memory>' }, { type: 'text', text: 'hi' }],
		} as Parameters<typeof toSdkUserMessage>[0]);
		expect(sdk.message.content).toBe('<clopen-memory>…</clopen-memory>\n\nhi');
	});
});
