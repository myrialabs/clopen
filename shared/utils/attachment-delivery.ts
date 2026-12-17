/**
 * Attachment delivery — whether a file reaches the model inline or as a file.
 *
 * Every model can work with every file: what it cannot read inline is saved
 * into the session's folder and named in the prompt, and the agent opens it
 * with its own tools (see backend/chat/attachments.ts). Inline is only taken
 * when it is sure to arrive, which needs two things at once:
 *
 *   - the MODEL accepts the kind (its catalog modalities), and
 *   - the ENGINE can carry it there — the adapter's prompt path and, for
 *     OpenCode, the AI SDK provider package behind the model.
 *
 * The two disagree often. A catalog says MiMo takes video, but OpenCode reaches
 * it through `@ai-sdk/openai-compatible`, which refuses a video part outright;
 * `@ai-sdk/deepseek`, `@ai-sdk/cohere` and `@ai-sdk/perplexity` drop parts
 * without a word. The tables below were measured, not read off docs: each
 * package was pointed at a local endpoint that recorded what it sent.
 *
 * Shared, so the composer warns with the same rule the stream applies.
 */

import type { EngineModel, EngineType } from '$shared/types/unified';
import { MAX_INLINE_ATTACHMENT_BYTES } from '$shared/constants/attachments';

/** Image types every vision model takes inline. */
export const INLINE_IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'] as const;
export const PDF_TYPE = 'application/pdf';

/** What one path to a model can carry inline. */
interface Transport {
	image: boolean;
	pdf: boolean;
	audio: readonly string[];
	video: readonly string[];
}

const NONE: Transport = { image: false, pdf: false, audio: [], video: [] };
const IMAGE: Transport = { ...NONE, image: true };
const IMAGE_PDF: Transport = { ...IMAGE, pdf: true };

/** `input_audio` on OpenAI-style chat APIs: wav and mp3 only. */
const INPUT_AUDIO = ['audio/wav', 'audio/mpeg', 'audio/mp3'];
const OPENAI_CHAT: Transport = { ...IMAGE_PDF, audio: INPUT_AUDIO };

/** What Gemini takes as inline data. */
const GEMINI: Transport = {
	...IMAGE_PDF,
	audio: ['audio/wav', 'audio/mpeg', 'audio/mp3', 'audio/aiff', 'audio/aac', 'audio/ogg', 'audio/flac'],
	video: ['video/mp4', 'video/mpeg', 'video/quicktime', 'video/x-msvideo', 'video/x-flv', 'video/webm', 'video/x-ms-wmv', 'video/3gpp']
};

/**
 * What each AI SDK provider package forwards, as OpenCode 1.18 runs it. A
 * package missing here is assumed to carry images only — the one kind every
 * package measured carries — and anything else is saved as a file.
 */
const AI_SDK_TRANSPORT: Record<string, Transport> = {
	'@ai-sdk/openai-compatible': OPENAI_CHAT,
	'@ai-sdk/deepinfra': OPENAI_CHAT,
	'@ai-sdk/togetherai': OPENAI_CHAT,
	'@ai-sdk/cerebras': OPENAI_CHAT,
	'@ai-sdk/openai': IMAGE_PDF,
	'@ai-sdk/azure': IMAGE_PDF,
	'@ai-sdk/anthropic': IMAGE_PDF,
	'@ai-sdk/google-vertex/anthropic': IMAGE_PDF,
	'@ai-sdk/mistral': IMAGE_PDF,
	'@ai-sdk/perplexity': IMAGE_PDF,
	'@ai-sdk/google': GEMINI,
	'@ai-sdk/google-vertex': GEMINI,
	'@openrouter/ai-sdk-provider': { ...OPENAI_CHAT, video: ['video/mp4', 'video/mpeg', 'video/quicktime', 'video/webm'] },
	'@ai-sdk/groq': IMAGE,
	'@ai-sdk/xai': IMAGE,
	'@ai-sdk/alibaba': IMAGE,
	'@ai-sdk/deepseek': NONE,
	'@ai-sdk/cohere': NONE
};

/**
 * What each adapter's prompt path carries. Qwen's SDK has no image or
 * document block for a user message, so nothing rides inline there; Codex,
 * Grok Build, Pi and Cline take images only.
 */
function engineTransport(engine: EngineType, model: EngineModel | undefined): Transport {
	switch (engine) {
		case 'claude-code':
		case 'copilot':
			return IMAGE_PDF;
		case 'codex':
		case 'grok-build':
		case 'pi':
		case 'cline':
			return IMAGE;
		case 'qwen':
			return NONE;
		case 'opencode':
			return (model?.transport && AI_SDK_TRANSPORT[model.transport]) || IMAGE;
	}
}

type InputModalities = EngineModel['modalities']['input'];

/** When the model is unknown, assume what the web composer assumes. */
const FALLBACK_MODALITIES: InputModalities = { text: true, image: true, pdf: true, audio: false, video: false };

/**
 * Whether a file of `mediaType` and `size` bytes goes to the model inline.
 * `model` is the catalog entry when known; an unknown model is treated as
 * one that sees images and PDFs, and the engine still has to carry them.
 */
export function deliversInline(engine: EngineType, model: EngineModel | undefined, mediaType: string, size: number): boolean {
	if (size > MAX_INLINE_ATTACHMENT_BYTES) return false;
	const accepts = model?.modalities.input ?? FALLBACK_MODALITIES;
	const carries = engineTransport(engine, model);
	if ((INLINE_IMAGE_TYPES as readonly string[]).includes(mediaType)) return accepts.image && carries.image;
	if (mediaType === PDF_TYPE) return accepts.pdf && carries.pdf;
	if (mediaType.startsWith('audio/')) return accepts.audio && carries.audio.includes(mediaType);
	if (mediaType.startsWith('video/')) return accepts.video && carries.video.includes(mediaType);
	return false;
}

/** Whether the model can look at an image at all, however it reaches it. */
export function seesImages(model: EngineModel | undefined): boolean {
	return model?.modalities.input.image ?? true;
}
