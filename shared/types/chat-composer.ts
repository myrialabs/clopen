import type { ContextSource } from './mentions';

export interface SavedChatDraftAttachment {
	id: string;
	fileName: string;
	mediaType: string;
	size: number;
	blob: string;
	context?: ContextSource;
}

export interface SavedChatDraftAttachmentInput {
	id: string;
	fileName: string;
	mediaType: string;
	size?: number;
	blob?: string;
	base64?: string;
	context?: ContextSource;
}

export interface SavedChatDraftAttachmentInput {
	id: string;
	fileName: string;
	mediaType: string;
	size?: number;
	blob?: string;
	base64?: string;
	context?: ContextSource;
}

export interface SavedChatDraft {
	id: string;
	sessionId: string;
	title: string;
	text: string;
	attachments: SavedChatDraftAttachment[];
	position: number;
	createdAt: string;
	updatedAt: string;
}
