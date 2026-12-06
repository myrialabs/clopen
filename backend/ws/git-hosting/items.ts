/**
 * Reading and changing issues and pull requests on the project's repository.
 *
 *   git-hosting:items            issues or pull requests, filtered and paged
 *   git-hosting:item             one item, with body, comments and mergeability
 *   git-hosting:labels           labels the repository defines
 *   git-hosting:update-item      edit a title or body
 *   git-hosting:states           the states an item can be moved to
 *   git-hosting:comment          add a comment
 *   git-hosting:comment-update   edit one
 *   git-hosting:comment-delete   delete one
 *   git-hosting:transition       change state
 *   git-hosting:assignees        who this repository can assign to
 *   git-hosting:set-assignees    replace an item's assignees
 *   git-hosting:set-labels       replace an item's labels
 *   git-hosting:set-reviewers    replace a pull request's requested reviewers
 *   git-hosting:create-issue     open a new issue
 *
 * Every route takes an optional `projectId` and nothing about accounts: the
 * repository and the account that reads it are the project's resolved `home`
 * (see `backend/git-hosting/repo-context.ts`), so no client can read a
 * project through a different repository than the Git panel shows.
 */

import { t } from 'elysia';
import { createRouter } from '$shared/utils/ws-server';
import { itemService } from '$backend/git-hosting';
import type { CommentSource, HostItemKind, HostItemState } from '$shared/types/git-hosting';
import { resolveHostingProject } from './context';
import { announceHostingChanged } from './events';
import {
	COMMENT_SCHEMA,
	COMMENT_SOURCE_SCHEMA,
	HOST_ITEM_DETAIL_SCHEMA,
	HOST_ITEM_SCHEMA,
	KIND_SCHEMA,
	RATE_LIMIT_SCHEMA
} from './schemas';

const STATE_FILTER_SCHEMA = t.Union([t.Literal('open'), t.Literal('closed'), t.Literal('all')]);

/** Present on every route. Empty means "the current project". */
const PROJECT_FIELD = { projectId: t.Optional(t.String()) };

const OK = t.Object({ ok: t.Boolean() });

export const itemsHandler = createRouter()
	.http('git-hosting:items', {
		data: t.Object({
			...PROJECT_FIELD,
			kind: KIND_SCHEMA,
			state: STATE_FILTER_SCHEMA,
			mineOnly: t.Boolean(),
			author: t.Optional(t.String()),
			labels: t.Optional(t.Array(t.String(), { maxItems: 20 })),
			since: t.Optional(t.String()),
			until: t.Optional(t.String()),
			search: t.Optional(t.String()),
			page: t.Optional(t.Number({ minimum: 1, maximum: 100 }))
		}),
		response: t.Object({
			items: t.Array(HOST_ITEM_SCHEMA),
			rateLimit: t.Union([RATE_LIMIT_SCHEMA, t.Null()]),
			hasMore: t.Boolean(),
			nextPage: t.Union([t.Number(), t.Null()])
		})
	}, async ({ data, conn }) => {
		const { projectId } = resolveHostingProject(conn, data.projectId);
		return itemService.list(projectId, {
			kind: data.kind as HostItemKind,
			state: data.state as HostItemState,
			mineOnly: data.mineOnly,
			...(data.author && { author: data.author }),
			...(data.labels?.length && { labels: data.labels }),
			...(data.since && { since: data.since }),
			...(data.until && { until: data.until }),
			...(data.search && { search: data.search }),
			...(data.page && { page: data.page })
		});
	})

	.http('git-hosting:labels', {
		data: t.Object({ ...PROJECT_FIELD }),
		response: t.Array(t.String())
	}, async ({ data, conn }) => {
		const { projectId } = resolveHostingProject(conn, data.projectId);
		return itemService.listLabels(projectId);
	})

	.http('git-hosting:update-item', {
		data: t.Object({
			...PROJECT_FIELD,
			kind: KIND_SCHEMA,
			id: t.String({ minLength: 1 }),
			title: t.Optional(t.String({ minLength: 1, maxLength: 400 })),
			body: t.Optional(t.String({ maxLength: 65_536 }))
		}),
		response: OK
	}, async ({ data, conn }) => {
		const { projectId } = resolveHostingProject(conn, data.projectId);
		await itemService.updateItem(projectId, data.kind as HostItemKind, data.id, {
			...(data.title !== undefined && { title: data.title }),
			...(data.body !== undefined && { body: data.body })
		});
		announceHostingChanged(projectId);
		return { ok: true };
	})

	.http('git-hosting:item', {
		data: t.Object({
			...PROJECT_FIELD,
			kind: KIND_SCHEMA,
			id: t.String({ minLength: 1 })
		}),
		response: HOST_ITEM_DETAIL_SCHEMA
	}, async ({ data, conn }) => {
		const { projectId } = resolveHostingProject(conn, data.projectId);
		return itemService.get(projectId, data.kind as HostItemKind, data.id);
	})

	.http('git-hosting:states', {
		data: t.Object({ ...PROJECT_FIELD, kind: KIND_SCHEMA }),
		response: t.Array(t.Object({
			value: t.String(),
			label: t.String(),
			category: t.Union([t.Literal('open'), t.Literal('closed'), t.Literal('merged'), t.Literal('draft')])
		}))
	}, async ({ data, conn }) => {
		const { projectId } = resolveHostingProject(conn, data.projectId);
		return itemService.listStates(projectId, data.kind as HostItemKind);
	})

	.http('git-hosting:comment', {
		data: t.Object({
			...PROJECT_FIELD,
			kind: KIND_SCHEMA,
			id: t.String({ minLength: 1 }),
			body: t.String({ minLength: 1, maxLength: 65_536 })
		}),
		response: COMMENT_SCHEMA
	}, async ({ data, conn }) => {
		const { projectId } = resolveHostingProject(conn, data.projectId);
		const comment = await itemService.comment(projectId, data.kind as HostItemKind, data.id, data.body);
		announceHostingChanged(projectId);
		return comment;
	})

	.http('git-hosting:comment-update', {
		data: t.Object({
			...PROJECT_FIELD,
			commentId: t.String({ minLength: 1 }),
			source: COMMENT_SOURCE_SCHEMA,
			body: t.String({ minLength: 1, maxLength: 65_536 })
		}),
		response: COMMENT_SCHEMA
	}, async ({ data, conn }) => {
		const { projectId } = resolveHostingProject(conn, data.projectId);
		const comment = await itemService.updateComment(
			projectId,
			{ id: data.commentId, source: data.source as CommentSource },
			data.body
		);
		announceHostingChanged(projectId);
		return comment;
	})

	.http('git-hosting:comment-delete', {
		data: t.Object({
			...PROJECT_FIELD,
			commentId: t.String({ minLength: 1 }),
			source: COMMENT_SOURCE_SCHEMA
		}),
		response: OK
	}, async ({ data, conn }) => {
		const { projectId } = resolveHostingProject(conn, data.projectId);
		await itemService.deleteComment(projectId, { id: data.commentId, source: data.source as CommentSource });
		announceHostingChanged(projectId);
		return { ok: true };
	})

	.http('git-hosting:transition', {
		data: t.Object({
			...PROJECT_FIELD,
			kind: KIND_SCHEMA,
			id: t.String({ minLength: 1 }),
			state: t.String({ minLength: 1 })
		}),
		response: OK
	}, async ({ data, conn }) => {
		const { projectId } = resolveHostingProject(conn, data.projectId);
		await itemService.transition(projectId, data.kind as HostItemKind, data.id, data.state);
		announceHostingChanged(projectId);
		return { ok: true };
	})

	.http('git-hosting:assignees', {
		data: t.Object({ ...PROJECT_FIELD }),
		response: t.Array(t.String())
	}, async ({ data, conn }) => {
		const { projectId } = resolveHostingProject(conn, data.projectId);
		return itemService.listAssignees(projectId);
	})

	.http('git-hosting:set-assignees', {
		data: t.Object({
			...PROJECT_FIELD,
			kind: KIND_SCHEMA,
			id: t.String({ minLength: 1 }),
			logins: t.Array(t.String(), { maxItems: 10 })
		}),
		response: OK
	}, async ({ data, conn }) => {
		const { projectId } = resolveHostingProject(conn, data.projectId);
		await itemService.setAssignees(projectId, data.kind as HostItemKind, data.id, data.logins);
		announceHostingChanged(projectId);
		return { ok: true };
	})

	.http('git-hosting:set-labels', {
		data: t.Object({
			...PROJECT_FIELD,
			kind: KIND_SCHEMA,
			id: t.String({ minLength: 1 }),
			labels: t.Array(t.String({ maxLength: 100 }), { maxItems: 50 })
		}),
		response: OK
	}, async ({ data, conn }) => {
		const { projectId } = resolveHostingProject(conn, data.projectId);
		await itemService.setLabels(projectId, data.kind as HostItemKind, data.id, data.labels);
		announceHostingChanged(projectId);
		return { ok: true };
	})

	.http('git-hosting:set-reviewers', {
		data: t.Object({
			...PROJECT_FIELD,
			id: t.String({ minLength: 1 }),
			logins: t.Array(t.String(), { maxItems: 15 })
		}),
		response: OK
	}, async ({ data, conn }) => {
		const { projectId } = resolveHostingProject(conn, data.projectId);
		await itemService.setReviewers(projectId, data.id, data.logins);
		announceHostingChanged(projectId);
		return { ok: true };
	})

	.http('git-hosting:create-issue', {
		data: t.Object({
			...PROJECT_FIELD,
			title: t.String({ minLength: 1, maxLength: 400 }),
			body: t.String({ maxLength: 65_536 }),
			assignees: t.Array(t.String(), { maxItems: 10 }),
			labels: t.Array(t.String(), { maxItems: 20 })
		}),
		response: HOST_ITEM_SCHEMA
	}, async ({ data, conn }) => {
		const { projectId } = resolveHostingProject(conn, data.projectId);
		const item = await itemService.createIssue(projectId, {
			title: data.title,
			body: data.body,
			assignees: data.assignees,
			labels: data.labels
		});
		announceHostingChanged(projectId);
		return item;
	});
