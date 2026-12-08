/**
 * Skills Router
 *
 * Entry point for Agent Skill management (Settings → Skills) — one feature
 * covering model-invoked skills and user-invoked `/slash` prompts:
 *   - skills:list / get / create / update / configure / import / delete — CRUD
 *   - skills:available — the chat "/" picker
 *   - skills:catalog / install — browse + install from a marketplace provider
 */

import { createRouter } from '$shared/utils/ws-server';
import { skillCrudHandler } from './crud';
import { skillCatalogHandler } from './catalog';

export const skillsRouter = createRouter()
	.merge(skillCrudHandler)
	.merge(skillCatalogHandler);
