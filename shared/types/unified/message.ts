/**
 * UnifiedMessage — the discriminated union of all persistent message types.
 *
 * All messages extend MessageBase which carries identity, session,
 * and context fields at the root level.
 */

import type { TokenUsage, StopReason } from './common';
import type { ToolUseBlock, ToolResult } from './tool';
import type { ContextSource } from '../mentions';

// ============================================================
// Message Base
// ============================================================

/** Engine account identity attached to every message */
export interface MessageAccount {
	id: number;
	name: string;
}

/** Parent references carried by every message */
export interface MessageParent {
	messageId: string | null;
	sessionId: string | null;
	toolUseId: string | null;
}

/** Model identity attached to every message */
export interface MessageModel {
	id: string;
	name: string;
}

/** Engine context attached to every message */
export interface MessageEngine {
	type: 'claude-code' | 'opencode' | 'copilot' | 'codex' | 'qwen' | 'pi' | 'cline' | 'grok-build';
	provider: string;
	model: MessageModel;
	account: MessageAccount;
	/**
	 * Reasoning/thinking level applied to this turn (native per engine — see
	 * `EngineModel.capabilities.reasoningControl`). Present only when the
	 * engine/model exposes a reasoning knob; absent for engines/models without one.
	 */
	reasoningEffort?: string | null;
	/**
	 * The concrete model that answered when the selected one is a router
	 * (Copilot's Auto): `model` keeps what the user picked, this names what
	 * the engine settled on. Absent when the engine reports no routing.
	 */
	routedModel?: MessageModel;
}

/** Common fields present on every message */
export interface MessageBase {
	createdAt: string;
	messageId: string;
	/** SDK-issued session ID. Null for messages that have no SDK session context
	 *  (e.g. user messages from the frontend, or messages where the SDK did not provide one). */
	sessionId: string | null;
	parent: MessageParent;
	engine: MessageEngine;
}

// ============================================================
// Content Blocks
// ============================================================

export interface TextBlock {
	type: 'text';
	text: string;
}

export interface ImageBlock {
	type: 'image';
	mediaType: string;
	data: string;
	/** Original file name, so the message (and editing it) shows what was attached. */
	title?: string | null;
	/** Attachment number within its message, from 1 — what `@1` in the text names. */
	index?: number;
	/** The stored original (backend/chat/attachment-store.ts), when it was uploaded. */
	blob?: string;
}

export interface DocumentBlock {
	type: 'document';
	mediaType: string;
	data: string;
	title: string | null;
	/** Attachment number within its message, from 1 — what `@1` in the text names. */
	index?: number;
	/** The stored original (backend/chat/attachment-store.ts), when it was uploaded. */
	blob?: string;
}

/**
 * An attachment the model does not read inline: copied into the chat's own
 * folder and named in the prompt instead (see backend/chat/attachments).
 * The message keeps where the copy is and which stored original it came
 * from, not its bytes. A folder is one too, with `mediaType` inode/directory.
 */
export interface FileBlock {
	type: 'file';
	mediaType: string;
	title: string | null;
	/** Size in bytes. */
	size: number;
	/** Absolute path of the saved copy — or of the file itself, for a mentioned project file. */
	path: string;
	/** Attachment number within its message, from 1 — what `@1` in the text names. */
	index?: number;
	/** What an `@` mention attached: read from the document's header when it was saved. */
	source?: ContextSource;
	/**
	 * The stored original (backend/chat/attachment-store.ts). `path` is this
	 * chat's copy, which the agent may have changed; this never changes.
	 */
	blob?: string;
}

export type UserContentBlock =
	| TextBlock
	| ToolResult
	| ImageBlock
	| DocumentBlock
	| FileBlock;

export type AssistantContentBlock =
	| TextBlock
	| ToolUseBlock;

// ============================================================
// Message Types
// ============================================================

/**
 * User-submitted message.
 * Contains text, file attachments, or tool execution results.
 */
export interface UserMessage extends MessageBase {
	type: 'user';
	content: UserContentBlock[];
	synthetic: boolean;
}

/**
 * AI assistant response.
 * Contains text and/or tool invocations.
 */
export interface AssistantMessage extends MessageBase {
	type: 'assistant';
	content: AssistantContentBlock[];
	stopReason: StopReason | null;
	usage: TokenUsage | null;
}

/**
 * Reasoning/thinking content from the model.
 * Displayed as a separate collapsible bubble in the UI.
 */
export interface ReasoningMessage extends MessageBase {
	type: 'reasoning';
	text: string;
}

/**
 * Context compaction boundary marker.
 * Rendered as a visual separator when the engine compacts context.
 */
export interface CompactBoundaryMessage extends MessageBase {
	type: 'compact_boundary';
	trigger: 'manual' | 'auto';
	preTokens: number;
}

// ============================================================
// UnifiedMessage
// ============================================================

/**
 * Discriminated union of all persistent message types.
 *
 * This is the canonical format for DB storage, WebSocket transport,
 * and frontend rendering. Engine adapters convert SDK-specific
 * formats to this type.
 */
export type UnifiedMessage =
	| UserMessage
	| AssistantMessage
	| ReasoningMessage
	| CompactBoundaryMessage;
