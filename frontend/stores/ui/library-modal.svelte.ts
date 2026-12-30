/**
 * Library Modal Store: what the user builds and reuses with any engine, and what
 * each engine may do with it.
 *
 * Kept apart from Settings: Settings is how Clopen behaves, the Library is what
 * the engines work with. One list mixing both had grown to 27 entries.
 */

import type { IconName } from '$shared/types/ui/icons';
import { closeSettingsModal } from './settings-modal.svelte';

export type LibrarySection = 'skills' | 'subagents' | 'instructions' | 'integrations' | 'permissions' | 'profiles';

export interface LibrarySectionMeta {
	id: LibrarySection;
	label: string;
	icon: IconName;
	description: string;
	/** Extra words Quick Search matches this section on — what people call what it holds. */
	keywords?: string[];
}

export const librarySections: LibrarySectionMeta[] = [
	{
		id: 'skills',
		label: 'Skills',
		icon: 'lucide:graduation-cap',
		// Absorbed the old Commands section: a slash command is a skill the user
		// invokes by name instead of one the agent picks up, so two menus meant
		// two editors over one artifact.
		description: 'Reusable prompts and /commands',
		keywords: ['commands', 'slash command', 'prompt', 'template', 'marketplace', 'snippet']
	},
	{
		id: 'subagents',
		label: 'Subagents',
		icon: 'lucide:bot',
		description: 'Specialized delegated agents',
		keywords: ['agents', 'delegate', 'sub agent', 'specialist', 'worker']
	},
	{
		id: 'instructions',
		label: 'Instructions',
		icon: 'lucide:scroll-text',
		description: 'Shared instruction block',
		keywords: ['agents.md', 'claude.md', 'system prompt', 'rules', 'guidelines', 'custom instructions', 'memory file']
	},
	{
		id: 'integrations',
		label: 'Integrations',
		icon: 'lucide:plug',
		// Absorbed the old Connectors section: built-in tools, connected accounts
		// and hand-installed MCP servers are one list now, because two places to
		// connect a service means two tokens in two tables.
		description: 'Connected services and tools',
		keywords: ['mcp', 'server', 'connector', 'connect', 'tools', 'oauth', 'github', 'slack', 'notion', 'linear', 'jira', 'api']
	},
	{
		id: 'permissions',
		label: 'Permissions',
		icon: 'lucide:shield-check',
		description: 'Per-agent tool allow/deny',
		keywords: ['allow', 'deny', 'tools', 'approve', 'block', 'allowlist', 'security', 'sandbox']
	},
	{
		id: 'profiles',
		label: 'Profiles',
		icon: 'lucide:layers',
		description: 'Reusable tool bundles',
		keywords: ['bundle', 'preset', 'tools', 'toolset', 'mcp']
	}
];

interface LibraryModalState {
	isOpen: boolean;
	activeSection: LibrarySection;
	/** A phone shows the menu first; a link to a section goes straight there. */
	menuOpen: boolean;
	/**
	 * Provider whose Connect dialog should open as soon as Integrations is shown.
	 *
	 * Set by a CTA that already knows what the user is trying to connect. Sending
	 * them to a list and letting them find Add → GitHub is three clicks of looking
	 * for something we already knew. IntegrationsSettings consumes and clears it.
	 */
	integrationFocusProvider: string | null;
}

export const libraryModalState = $state<LibraryModalState>({
	isOpen: false,
	activeSection: 'skills',
	menuOpen: true,
	integrationFocusProvider: null
});

/**
 * Settings gives way to the Library, while Settings opened from the Library lies
 * on top of it: a link there ("which model writes this?") must not close an
 * editor with unsaved text. So the Library is never hidden behind Settings.
 */
export function openLibrary(section?: LibrarySection) {
	closeSettingsModal();
	libraryModalState.isOpen = true;
	libraryModalState.activeSection = section ?? libraryModalState.activeSection;
	libraryModalState.menuOpen = section === undefined;
}

export function closeLibrary() {
	libraryModalState.isOpen = false;
}

export function setLibrarySection(section: LibrarySection) {
	libraryModalState.activeSection = section;
}

/**
 * Open Integrations with one provider's Connect dialog already up.
 *
 * `providerId` is a hint, not a promise: a provider that is not in the registry
 * (or is already connected) simply lands on the list, which is the same place
 * the user would have arrived at anyway.
 */
export function openIntegrationConnect(providerId: string) {
	libraryModalState.integrationFocusProvider = providerId;
	openLibrary('integrations');
}
