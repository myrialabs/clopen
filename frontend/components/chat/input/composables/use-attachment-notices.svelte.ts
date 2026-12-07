import ws from '$frontend/utils/ws';
import { debug } from '$shared/utils/logger';
import { ENGINES } from '$shared/constants/engines';
import { mentionToken } from '$shared/utils/attachment-mentions';
import { deliversInline, seesImages } from '$shared/utils/attachment-delivery';
import type { EngineModel, EngineType } from '$shared/types/unified';
import type { FileAttachment } from './use-file-handling.svelte';

interface NoticeInputs {
	attachments: () => FileAttachment[];
	engine: () => EngineType;
	model: () => EngineModel | undefined;
	projectId: () => string | undefined;
	profileId: () => number | null;
}

/**
 * What the model will miss in the attached files, said before the message is
 * sent. Quiet when every file gets through — that is the normal case: a file
 * that does not go inline is saved and the engine opens it with its tools.
 * Only two things stop that: a model with no vision cannot look at an image
 * however it arrives, and an engine whose file tools are all blocked in
 * Settings → Permissions is handed a path it cannot open.
 */
export function useAttachmentNotices(inputs: NoticeInputs) {
	let canOpenFiles = $state(true);
	let generation = 0;

	const hasAttachments = $derived(inputs.attachments().length > 0);

	// Asked only while something is attached, again when the engine, project
	// or profile changes. A late answer for an earlier choice is dropped.
	$effect(() => {
		const engine = inputs.engine();
		const projectId = inputs.projectId();
		const profileId = inputs.profileId();
		if (!hasAttachments) return;
		const current = ++generation;
		ws.http('permissions:file-access', { engine, projectId, profileId })
			.then((result) => {
				if (current === generation) canOpenFiles = result.canOpenFiles;
			})
			.catch((error) => {
				// Unknown is not a reason to warn.
				debug.warn('chat', 'Could not check file access for attachments:', error);
				if (current === generation) canOpenFiles = true;
			});
	});

	const notices = $derived.by(() => {
		const attachments = inputs.attachments();
		if (attachments.length === 0) return [];
		const engine = inputs.engine();
		const model = inputs.model();
		const list: string[] = [];

		const unseen = attachments
			.map((attachment, i) => ({ attachment, number: i + 1 }))
			.filter(({ attachment }) => attachment.type === 'image' && !attachment.context);
		if (unseen.length > 0 && model && !seesImages(model)) {
			list.push(`${model.engine.model.name} has no vision, so it can't look at ${tokens(unseen.map(({ number }) => number))}.`);
		}

		const saved = attachments
			.map((attachment, i) => ({ attachment, number: i + 1 }))
			.filter(({ attachment }) => attachment.context || !deliversInline(engine, model, attachment.file.type, attachment.file.size));
		if (saved.length > 0 && !canOpenFiles) {
			const name = ENGINES.find((entry) => entry.type === engine)?.name ?? engine;
			list.push(`${name} can't open ${tokens(saved.map(({ number }) => number))}: its file tools are blocked in Settings → Permissions.`);
		}
		return list;
	});

	return {
		get notices() {
			return notices;
		}
	};
}

function tokens(numbers: number[]): string {
	const names = numbers.map(mentionToken);
	if (names.length === 1) return names[0];
	return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}
