/**
 * Settings Modal Store - Svelte 5 Runes
 * Controls the visibility and active section of the settings modal
 */

import type { IconName } from '$shared/types/ui/icons';
import type { EngineType } from '$shared/types/unified';

export type SettingsSection =
	| 'assistant'
	| 'commit-message'
	| 'git-identities'
	| 'sync'
	| 'ssh-keys'
	| 'artifacts'
	| 'engines'
	| 'usage'
	| 'stack'
	| 'integrations'
	| 'skills'
	| 'subagents'
	| 'instructions'
	| 'permissions'
	| 'file-shares'
	| 'memory'
	| 'memory-graph'
	| 'profiles'
	| 'appearance'
	| 'notifications'
	| 'chat-apps'
	| 'tunnel'
	| 'access'
	| 'files'
	| 'machine'
	| 'storage'
	| 'system'
	| 'support';

/** Sidebar grouping. Sections are rendered under their group header. */
export type SettingsGroup =
	| 'models'
	| 'infrastructure'
	| 'artifacts-access'
	| 'preferences'
	| 'system';

/** Ordered group definitions for the settings sidebar. */
export const settingsGroups: { id: SettingsGroup; label: string }[] = [
	{ id: 'models', label: 'Models' },
	{ id: 'infrastructure', label: 'Infrastructure' },
	{ id: 'artifacts-access', label: 'Artifacts & Access' },
	{ id: 'preferences', label: 'Preferences' },
	{ id: 'system', label: 'System' }
];

interface SettingsModalState {
	isOpen: boolean;
	activeSection: SettingsSection;
	/**
	 * Engine to focus when the Engines section is shown. Set by callers that
	 * deep-link into a specific engine sub-tab (e.g. EngineModelPicker's
	 * "Go to Engines" CTA); AIEnginesSettings consumes and clears it.
	 */
	engineFocus: EngineType | null;
	/**
	 * Provider whose Connect dialog should open as soon as Integrations is shown.
	 *
	 * Set by a CTA that already knows what the user is trying to connect. Sending them to a list and letting
	 * them find Add → GitHub is three clicks of looking for something we already
	 * knew. IntegrationsSettings consumes and clears it.
	 */
	integrationFocusProvider: string | null;
	/** Tab Git Accounts should open on, for a deep link. Consumed and cleared there. */
	gitAccountsTab: 'services' | 'identities' | null;
	/** Stack entry to open and scroll to, for a deep link. Consumed and cleared there. */
	stackFocus: 'preview-pack' | null;
	/**
	 * Engine account to open for fixing (sign in again, replace a key), set by
	 * "Sign in again" on a usage card. The engine's panel starts the fix and
	 * clears it.
	 */
	accountFix: { engine: EngineType; accountId: number } | null;
}

// Settings sections metadata
export interface SettingsSectionMeta {
	id: SettingsSection;
	label: string;
	icon: IconName;
	description: string;
	group: SettingsGroup;
	/** Extra words Quick Search matches this section on — what people call what it holds. */
	keywords?: string[];
}

export const settingsSections: SettingsSectionMeta[] = [
	{
		id: 'assistant',
		label: 'Assistant',
		icon: 'lucide:bot',
		description: 'Chat engine and model',
		group: 'models',
		keywords: ['model', 'engine', 'default model', 'claude', 'codex', 'chat', 'ai', 'llm', 'reasoning', 'effort', 'thinking']
	},
	{
		id: 'commit-message',
		label: 'Git',
		icon: 'lucide:git-branch',
		description: 'Commits and branches',
		group: 'models',
		keywords: ['commit message', 'branch name', 'generate', 'ai commit', 'conventional commits']
	},
	{
		id: 'git-identities',
		label: 'Git Accounts',
		icon: 'lucide:user-round-cog',
		description: 'GitHub, GitLab… and commit identity',
		group: 'infrastructure',
		keywords: ['github', 'gitlab', 'gitea', 'bitbucket', 'login', 'sign in', 'token', 'author', 'email', 'identity', 'credentials']
	},
	{
		id: 'sync',
		label: 'Sync & Backup',
		icon: 'lucide:refresh-cw',
		description: 'Git Sync, database transfer and backups',
		group: 'infrastructure',
		keywords: ['git sync', 'device sync', 'portable config', 'remote repository', 'database export', 'database import', 'backup']
	},
	{
		id: 'ssh-keys',
		label: 'SSH Keys',
		icon: 'lucide:key-round',
		description: 'Create keys for GitHub and servers',
		group: 'infrastructure',
		keywords: ['ssh', 'ssh key', 'ssh-keygen', 'public key', 'id_rsa', 'id_ed25519', 'fingerprint', 'authorized_keys', 'ssh-agent', 'signing', 'deploy key']
	},
	{
		id: 'artifacts',
		label: 'Artifacts',
		icon: 'lucide:sparkles',
		description: 'Model for extensions',
		group: 'models',
		keywords: ['extensions', 'generate', 'authoring', 'model']
	},
	{
		id: 'memory',
		label: 'Memory',
		icon: 'lucide:brain',
		description: 'Model for long-term memory',
		group: 'models',
		keywords: ['model', 'long-term', 'remember', 'recall', 'embedding']
	},
	{
		id: 'engines',
		label: 'Engines',
		icon: 'lucide:circuit-board',
		description: 'Accounts and providers',
		group: 'infrastructure',
		keywords: ['claude', 'codex', 'copilot', 'grok', 'grok build', 'cursor', 'opencode', 'qwen', 'pi', 'gemini', 'openai', 'anthropic', 'api key', 'login', 'sign in', 'account', 'provider', 'subscription', 'oauth']
	},
	{
		id: 'usage',
		label: 'Usage',
		icon: 'lucide:battery-medium',
		description: 'Spend, limits and budgets',
		group: 'infrastructure',
		keywords: ['tokens', 'cost', 'spend', 'billing', 'quota', 'limit', 'budget', 'credits', 'rate limit', 'price']
	},
	{
		id: 'stack',
		label: 'Stack',
		icon: 'lucide:hammer',
		description: 'Engines, runtimes & tools',
		group: 'infrastructure',
		keywords: ['runtime', 'install', 'tools', 'node', 'python', 'bun', 'cli', 'dependencies', 'packages', 'preview pack', 'chromium', 'browser']
	},
	{
		id: 'memory-graph',
		label: 'Memory',
		icon: 'lucide:brain',
		description: 'What gets remembered',
		group: 'infrastructure',
		keywords: ['remember', 'recall', 'knowledge', 'graph', 'forget', 'privacy', 'learned']
	},
	{
		id: 'tunnel',
		label: 'Tunnel',
		icon: 'lucide:globe',
		description: 'Cloudflare tunnel services',
		group: 'infrastructure',
		keywords: ['cloudflare', 'domain', 'public url', 'expose', 'cloudflared']
	},
	{
		id: 'file-shares',
		label: 'File Shares',
		icon: 'lucide:link',
		// Infrastructure, not Artifacts & Access: a share link is a way out of
		// this server, like a tunnel — nothing to do with what an engine can
		// reach.
		description: 'Links that expose a single file',
		group: 'infrastructure',
		keywords: ['share', 'link', 'public link', 'download link', 'expose file']
	},
	{
		id: 'integrations',
		label: 'Integrations',
		icon: 'lucide:plug',
		// Absorbed the old Connectors section: built-in tools, connected accounts
		// and hand-installed MCP servers are one list now, because two places to
		// connect a service means two tokens in two tables.
		description: 'Connected services and tools',
		group: 'artifacts-access',
		keywords: ['mcp', 'server', 'connector', 'connect', 'tools', 'oauth', 'github', 'slack', 'notion', 'linear', 'jira', 'api']
	},
	{
		id: 'skills',
		label: 'Skills',
		icon: 'lucide:graduation-cap',
		// Absorbed the old Commands section: a slash command is a skill the user
		// invokes by name instead of one the agent picks up, so two menus meant
		// two editors over one artifact.
		description: 'Reusable prompts and /commands',
		group: 'artifacts-access',
		keywords: ['commands', 'slash command', 'prompt', 'template', 'marketplace', 'snippet']
	},
	{
		id: 'subagents',
		label: 'Subagents',
		icon: 'lucide:bot',
		description: 'Specialized delegated agents',
		group: 'artifacts-access',
		keywords: ['agents', 'delegate', 'sub agent', 'specialist', 'worker']
	},
	{
		id: 'instructions',
		label: 'Instructions',
		icon: 'lucide:scroll-text',
		description: 'Shared instruction block',
		group: 'artifacts-access',
		keywords: ['agents.md', 'claude.md', 'system prompt', 'rules', 'guidelines', 'custom instructions', 'memory file']
	},
	{
		id: 'permissions',
		label: 'Permissions',
		icon: 'lucide:shield-check',
		description: 'Per-engine tool allow/deny',
		group: 'artifacts-access',
		keywords: ['allow', 'deny', 'tools', 'approve', 'block', 'allowlist', 'security', 'sandbox']
	},
	{
		id: 'profiles',
		label: 'Profiles',
		icon: 'lucide:layers',
		description: 'Reusable tool bundles',
		group: 'artifacts-access',
		keywords: ['bundle', 'preset', 'tools', 'toolset', 'mcp']
	},
	{
		id: 'appearance',
		label: 'Appearance',
		icon: 'lucide:palette',
		description: 'Theme and layout',
		group: 'preferences',
		keywords: ['theme', 'dark mode', 'light mode', 'font size', 'text size', 'zoom', 'layout', 'color', 'look', 'ui', 'message layout', 'compact']
	},
	{
		id: 'notifications',
		label: 'Notifications',
		icon: 'lucide:bell',
		description: 'Sound and push notifications',
		group: 'preferences',
		keywords: ['sound', 'push', 'alert', 'notify', 'volume', 'mute', 'beep', 'browser notification']
	},
	{
		id: 'chat-apps',
		label: 'Chat Apps',
		icon: 'lucide:send',
		description: 'Control Clopen from Telegram',
		group: 'preferences',
		keywords: ['telegram', 'bot', 'messaging', 'mobile', 'remote control', 'chat app']
	},
	{
		id: 'access',
		label: 'Sign-in & Devices',
		icon: 'lucide:shield',
		description: 'Login and devices',
		group: 'system',
		keywords: ['login', 'password', 'passkey', 'sign in', 'sign out', 'logout', 'devices', 'sessions', 'security', 'authentication', 'auth', 'pin', '2fa', 'mfa', 'two-factor', 'two-step', 'authenticator', 'totp', 'backup codes', 'ip', 'whitelist', 'allowlist', 'allowed addresses', 'sign-in history']
	},
	{
		id: 'files',
		label: 'Files & Folders',
		icon: 'lucide:folder-cog',
		description: 'Project folders Clopen may open',
		group: 'system',
		keywords: ['folders', 'directory', 'workspace', 'project folder', 'allowed paths']
	},
	{
		id: 'machine',
		label: 'Machine',
		icon: 'lucide:server',
		description: 'Hardware and status',
		group: 'system',
		keywords: ['cpu', 'ram', 'memory usage', 'battery', 'gpu', 'disk', 'hardware', 'specs', 'system info', 'device', 'server', 'status', 'uptime']
	},
	{
		id: 'storage',
		label: 'Storage',
		icon: 'lucide:hard-drive',
		description: 'Disk usage and cleanup',
		group: 'system',
		keywords: ['disk', 'space', 'cleanup', 'clear', 'cache', 'delete data', 'reset', 'size']
	},
	{
		id: 'system',
		label: 'Updates',
		icon: 'lucide:refresh-cw',
		description: 'Version and release notes',
		group: 'system',
		keywords: ['update', 'upgrade', 'version', 'release notes', 'changelog', 'about']
	},
	{
		id: 'support',
		label: 'Support Clopen',
		icon: 'lucide:heart',
		description: 'Help fund development',
		group: 'system',
		keywords: ['donate', 'donation', 'sponsor', 'fund', 'help', 'contribute']
	}
];

// Create the state using Svelte 5 runes
export const settingsModalState = $state<SettingsModalState>({
	isOpen: false,
	activeSection: 'assistant',
	engineFocus: null,
	accountFix: null,
	integrationFocusProvider: null,
	gitAccountsTab: null,
	stackFocus: null
});

// Helper functions
export function openSettingsModal(section: SettingsSection = 'assistant') {
	settingsModalState.isOpen = true;
	settingsModalState.activeSection = section;
}

export function closeSettingsModal() {
	settingsModalState.isOpen = false;
}

export function setActiveSection(section: SettingsSection) {
	settingsModalState.activeSection = section;
}

export function toggleSettingsModal() {
	settingsModalState.isOpen = !settingsModalState.isOpen;
}

/**
 * Open Integrations with one provider's Connect dialog already up.
 *
 * `providerId` is a hint, not a promise: a provider that is not in the registry
 * (or is already connected) simply lands on the list, which is the same place
 * the user would have arrived at anyway.
 */
export function openIntegrationConnect(providerId: string) {
	settingsModalState.isOpen = true;
	settingsModalState.activeSection = 'integrations';
	settingsModalState.integrationFocusProvider = providerId;
}

/** Switch to the Engines section and request a specific engine sub-tab. */
export function focusEngineSection(engine: EngineType) {
	settingsModalState.activeSection = 'engines';
	settingsModalState.engineFocus = engine;
}

/** Open Settings → Stack on one entry, expanded. */
export function openStackEntry(entry: NonNullable<SettingsModalState['stackFocus']>) {
	settingsModalState.stackFocus = entry;
	openSettingsModal('stack');
}

/** Open Settings → Engines on one account, with its sign-in (or key) form already started. */
export function openAccountFix(engine: EngineType, accountId: number) {
	settingsModalState.isOpen = true;
	settingsModalState.activeSection = 'engines';
	settingsModalState.engineFocus = engine;
	settingsModalState.accountFix = { engine, accountId };
}

/** Called by an engine panel once it has started the requested fix. */
export function clearAccountFix() {
	settingsModalState.accountFix = null;
}

/** Called by AIEnginesSettings after consuming the focus request. */
export function clearEngineFocus() {
	settingsModalState.engineFocus = null;
}
