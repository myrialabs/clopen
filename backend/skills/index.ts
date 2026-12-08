/**
 * Agent Skills — public facade.
 *
 * The single entry point the rest of the backend imports from. A skill is a
 * folder with a SKILL.md, read where it lives (`~/.agents/skills` and every
 * tool's own skills folder — see `./locations`); Clopen keeps only its settings
 * on top. This module hides the discovery, the settings, the marketplace, the
 * slash-invocation expander, and the per-engine delivery.
 *
 * Since migration 079 this module owns what used to be two features: a skill is
 * invoked by the MODEL (`auto` trigger, advertised through its description) or
 * by the USER (`slash` trigger, typed as `/<slug>` and expanded here), or both.
 * Any skill the stream may use can also be picked with `@` (backend/mentions),
 * whatever its triggers — several at once, anywhere in the message.
 *
 *   - CATALOG (`./catalog`)     — every skill on disk + its settings.
 *   - SERVICE (`./service`)     — what Settings → Skills does to them.
 *   - INVOKE (`./invoke`)       — expand `/<slug> args` into the engine prompt.
 *   - MARKETPLACE (`./marketplace`) — browse + install from the registry.
 *   - SYNC (`./sync`)           — hand each engine its skills at stream start.
 */

export { skillService } from './service';
export type { SkillDTO, SkillCopyDTO, SkillInputFields, SkillSettingsInput, ParsedSkillPreview, AvailableSkill } from './service';

export { skillCatalog, usableSkills, automaticSkills } from './catalog';
export type { SkillEntry, SkillCopy } from './catalog';

export { skillLocations, allSkillDirs, getSharedSkillsDir, isSkillLocationId, SKILL_LOCATION_IDS } from './locations';
export type { SkillLocation, SkillLocationId } from './locations';

export { expandSlashInvocation, parseSlashInvocation, requiredSkillsFor, invocableSlugs } from './invoke';
export type { ExpandedInvocation, SlashInvocation, InvocationContext } from './invoke';

export { listMarketplaceSkills, fetchMarketplaceSkill } from './marketplace';
export type { MarketplaceSkill, MarketplacePage } from './marketplace';

export {
	syncSkills,
	syncSkillsAllEngines,
	buildSkillsPromptContext,
	codexSkillOverrides,
	copilotSkillDirectories,
	qwenSkillSettings,
	piSkillPlan,
	stripLegacyCommandArtifacts
} from './sync';
export type { SkillEngine } from './sync';
