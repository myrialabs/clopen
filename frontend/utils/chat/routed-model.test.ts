import { describe, expect, test } from 'bun:test';
import { latestRoutedModel } from './routed-model';

function reply(modelId: string, routedModel?: { id: string; name: string }, type = 'copilot') {
	return {
		type: 'assistant',
		engine: { type, provider: 'github', model: { id: modelId, name: '' }, account: { id: 0, name: '' }, ...(routedModel && { routedModel }) },
	};
}

describe('latestRoutedModel', () => {
	const luna = { id: 'gpt-6-luna', name: 'GPT-6 Luna' };

	test('names what Auto picked for the latest reply', () => {
		const messages = [reply('auto', { id: 'mai-code-2-flash', name: 'MAI Code 2 Flash' }), { type: 'user' }, reply('auto', luna), { type: 'user' }];
		expect(latestRoutedModel(messages, 'copilot', 'auto')).toEqual(luna);
	});

	test('nothing once the selection moved away from the reply\'s model', () => {
		expect(latestRoutedModel([reply('auto', luna)], 'copilot', 'gpt-6-luna')).toBeNull();
		expect(latestRoutedModel([reply('auto', luna)], 'codex', 'auto')).toBeNull();
	});

	test('nothing for a reply without routing, or no reply yet', () => {
		expect(latestRoutedModel([reply('auto')], 'copilot', 'auto')).toBeNull();
		expect(latestRoutedModel([{ type: 'user' }], 'copilot', 'auto')).toBeNull();
	});
});
