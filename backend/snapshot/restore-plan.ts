/**
 * What a restore does to each file, and which files it asks about.
 *
 * The rule: the AI's own changes after the restore point are undone without
 * asking — that is what restore means. Everything else that changed since —
 * the user's edits, deletions and new files, another chat's work — is listed,
 * and goes back only if ticked. One default is ticked: a file the user deleted
 * that git cannot bring back (`.env`, an ignored or uncommitted file), because
 * leaving it out loses it for good while bringing it back costs a delete.
 *
 * Changes git made (pull, checkout, merge) never reach this module: they are
 * left out when the outside changes are recorded.
 *
 * Pure: the snapshot service gathers the inputs from disk, git and the
 * database, which keeps every decision here testable on its own.
 */

import type { RestoreChange, RestoreGroup, RestoreItem, RestoreChoice, RestorePreview } from '$shared/types/restore';
import { RESTORE_GROUPS, RESTORE_LIST_LIMIT } from '$shared/types/restore';

export interface RestorePlanInput {
	/** Files this chat's AI changed, as they were at the restore point ('' = absent). */
	aiTarget: Map<string, string>;
	/** Every content this chat's AI is known to have left each file in ('' included). */
	aiContents: Map<string, Set<string>>;
	/** Files changed outside this chat's turns after the restore point, as they were at it. */
	outsideTarget: Map<string, string>;
	/** Files changed outside this chat's turns since the earlier of the restore point and HEAD. */
	touchedOutside: Set<string>;
	/** Files another chat changed since then. */
	otherChat: Set<string>;
	/** Each candidate file on disk now ('' = absent). A file missing here could not be read and is left alone. */
	current: Map<string, string>;
	/** Files a repository tracks. */
	tracked: Set<string>;
}

export interface RestorePlan {
	/** The AI's changes: always undone. Path → content to put back ('' = remove). */
	apply: Map<string, string>;
	/** Everything else that differs from the restore point, for the user to decide. */
	items: RestoreItem[];
}

function changeOf(target: string, current: string): RestoreChange {
	if (!target) return 'added';
	if (!current) return 'deleted';
	return 'edited';
}

export function planRestore(input: RestorePlanInput): RestorePlan {
	const apply = new Map<string, string>();
	const items: RestoreItem[] = [];

	const ask = (path: string, target: string, current: string, aiFile: boolean) => {
		let change = changeOf(target, current);
		// A file the AI created after the restore point and the user then edited:
		// what the user did was edit it, whatever undoing that takes.
		if (aiFile && change === 'added') change = 'edited';
		const group: RestoreGroup = input.otherChat.has(path) ? 'other-chat' : change;
		const inGit = input.tracked.has(path);
		items.push({ path, change, group, inGit, checked: group === 'deleted' && !inGit, targetHash: target });
	};

	for (const [path, target] of input.aiTarget) {
		const current = input.current.get(path);
		if (current === undefined || current === target) continue;
		// Still as the AI left it, and nobody else touched it since: undo it.
		const aiLeftIt = input.aiContents.get(path)?.has(current) ?? false;
		if (aiLeftIt && !input.touchedOutside.has(path) && !input.otherChat.has(path)) {
			apply.set(path, target);
		} else {
			ask(path, target, current, true);
		}
	}

	for (const [path, target] of input.outsideTarget) {
		if (input.aiTarget.has(path)) continue;
		const current = input.current.get(path);
		if (current === undefined || current === target) continue;
		ask(path, target, current, false);
	}

	items.sort((a, b) => a.path.localeCompare(b.path));
	return { apply, items };
}

/** The dialog's view of a plan: counts always, the list unless it is too long. */
export function previewOf(items: RestoreItem[]): RestorePreview {
	const counts = Object.fromEntries(RESTORE_GROUPS.map((group) => [group, { total: 0, checked: 0 }])) as RestorePreview['counts'];
	for (const item of items) {
		counts[item.group].total++;
		if (item.checked) counts[item.group].checked++;
	}
	const tooMany = items.length > RESTORE_LIST_LIMIT;
	return { items: tooMany ? [] : items, counts, tooMany };
}

/** Whether `item` goes back under `choice` (see RestoreChoice). */
export function isChosen(item: RestoreItem, choice: RestoreChoice | undefined, chosenPaths: Set<string> | null): boolean {
	if (chosenPaths) return chosenPaths.has(item.path);
	const whole = choice?.groups?.[item.group];
	return whole ?? item.checked;
}
