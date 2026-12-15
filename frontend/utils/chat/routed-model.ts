import type { MessageEngine, MessageModel } from '$shared/types/unified';

/**
 * The model a router selection (Copilot's Auto) last settled on in this chat,
 * read off the latest assistant reply. Null when that reply was answered under
 * another engine or model than the one now selected, or named no routing —
 * so switching away from Auto, or to a chat that never used it, shows nothing.
 */
export function latestRoutedModel(
	messages: readonly unknown[],
	engine: string,
	modelId: string
): MessageModel | null {
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i] as { type?: string; engine?: MessageEngine };
		if (message.type !== 'assistant' || !message.engine) continue;
		const replied = message.engine;
		if (replied.type !== engine || replied.model.id !== modelId) return null;
		return replied.routedModel ?? null;
	}
	return null;
}
