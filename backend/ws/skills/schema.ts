/**
 * Wire shape of a skill, shared by the CRUD and marketplace routers so the two
 * can't drift apart.
 */

import { t } from 'elysia';
import { SKILL_LOCATION_IDS } from '$backend/skills';
import { ARTIFACT_ENGINES } from '$backend/artifacts';

export const TRIGGER_SCHEMA = t.Union([t.Literal('auto'), t.Literal('slash')]);

export const LOCATION_SCHEMA = t.Union(SKILL_LOCATION_IDS.map(id => t.Literal(id)));

export const ENGINE_SCHEMA = t.Union(ARTIFACT_ENGINES.map(engine => t.Literal(engine)));

export const SKILL_SCHEMA = t.Object({
	slug: t.String(),
	name: t.String(),
	description: t.String(),
	source: t.Union([t.Literal('custom'), t.Literal('imported'), t.Literal('marketplace'), t.Literal('external')]),
	marketplaceRef: t.Union([t.String(), t.Null()]),
	version: t.Union([t.String(), t.Null()]),
	license: t.Union([t.String(), t.Null()]),
	triggers: t.Array(TRIGGER_SCHEMA),
	argumentHint: t.Union([t.String(), t.Null()]),
	uses: t.Array(t.String()),
	enabled: t.Boolean(),
	engines: t.Array(ENGINE_SCHEMA),
	location: LOCATION_SCHEMA,
	locationLabel: t.String(),
	path: t.String(),
	copies: t.Array(t.Object({ location: LOCATION_SCHEMA, label: t.String(), path: t.String() })),
	createdAt: t.Union([t.String(), t.Null()])
});
