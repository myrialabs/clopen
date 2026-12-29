import { describe, expect, it } from 'bun:test';
import { chatTitle, NEW_CHAT_NAME } from './chat-title';

describe('chatTitle', () => {
	it('prefers the name it was given over its first message', () => {
		expect(chatTitle({ title: 'Checkout', head_title: 'fix the checkout', message_count: 2 })).toBe('Checkout');
		expect(chatTitle({ head_title: 'fix the checkout', message_count: 2 })).toBe('fix the checkout');
	});

	it('hides the placeholder of a chat nothing was sent in', () => {
		expect(chatTitle({ title: 'Shared Chat - shop (12/29/2026, 9:00:00 AM)', message_count: 0 })).toBe(NEW_CHAT_NAME);
		expect(chatTitle({})).toBe(NEW_CHAT_NAME);
	});
});
