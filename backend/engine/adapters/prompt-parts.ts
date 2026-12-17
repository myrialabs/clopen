/**
 * One text item per run of text in a prompt.
 *
 * Clopen's context (memory, skills) arrives as its own text block ahead of
 * the user's words. Engines that pass each block on as a separate content
 * item hand OpenAI-compatible providers a message with several text items,
 * and some reject that: Cloudflare Workers AI answers `@cf/openai/gpt-oss-20b`
 * with 400 "oneOf at '/' not met" for two text items and accepts one. Every
 * provider takes a single item, and Claude, Codex, Copilot, Grok Build, Pi and
 * Cline already send the prompt's text as one string.
 */
export function mergeAdjacentTextParts(parts: Array<{ type: string; text?: string }>): void {
	for (let i = parts.length - 1; i > 0; i--) {
		const prev = parts[i - 1];
		const part = parts[i];
		if (prev.type !== 'text' || part.type !== 'text') continue;
		prev.text = [prev.text, part.text].filter(Boolean).join('\n\n');
		parts.splice(i, 1);
	}
}
