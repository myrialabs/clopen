/**
 * Settings Modal Store - Svelte 5 Runes
 * Controls the visibility and active section of the settings modal.
 *
 * Settings is how Clopen behaves. What the user builds and reuses (skills,
 * subagents, instructions, integrations, profiles) lives in the Library, see
 * `library-modal.svelte.ts`.
 */

import type { IconName } from '$shared/types/ui/icons';
import type { EngineType } from '$shared/types/unified';
import type { ModelJob } from '$frontend/stores/features/model-jobs.svelte';

export type SettingsSection =
	| 'models'
	| 'engines'
	| 'usage'
	| 'memory'
	| 'permissions'
	| 'git'
	| 'chat-apps'
	| 'tunnel'
	| 'file-shares'
	| 'appearance'
	| 'notifications'
	| 'access'
	| 'files'
	| 'mobile-dev'
	| 'machine'
	| 'storage'
	| 'system'
	| 'support';

/** Sidebar grouping. Sections are rendered under their group header. */
export type SettingsGroup = 'ai' | 'connections' | 'preferences' | 'system';

/** Ordered group definitions for the settings sidebar. */
export const settingsGroups: { id: SettingsGroup; label: string }[] = [
	{ id: 'ai', label: 'AI' },
	{ id: 'connections', label: 'Connections' },
	{ id: 'preferences', label: 'Preferences' },
	{ id: 'system', label: 'System' }
];

export type EnginesTab = 'accounts' | 'install';
export type GitTab = 'services' | 'identities' | 'ssh-keys' | 'messages';

interface SettingsModalState {
	isOpen: boolean;
	activeSection: SettingsSection;
	/** The part of Engines that is shown. */
	enginesTab: EnginesTab;
	/** The part of Git that is shown. */
	gitTab: GitTab;
	/** Row of Models to open, for a deep link. Consumed and cleared there. */
	modelsFocus: ModelJob | null;
	/**
	 * Engine to focus when the Engines section is shown. Set by callers that
	 * deep-link into a specific engine (e.g. EngineModelPicker's "Configure"
	 * button); AIEnginesSettings consumes and clears it.
	 */
	engineFocus: EngineType | null;
	/** Entry of Engines → Install to open and scroll to, for a deep link. Consumed and cleared there. */
	installFocus: 'preview-pack' | null;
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
		id: 'models',
		label: 'Models',
		icon: 'lucide:cpu',
		description: 'Which model does what',
		group: 'ai',
		keywords: ['model', 'default model', 'free model', 'claude', 'codex', 'chat', 'assistant', 'ai', 'llm', 'reasoning', 'effort', 'thinking', 'commit message', 'generate', 'memory']
	},
	{
		id: 'engines',
		label: 'Agents',
		icon: 'lucide:bot',
		description: 'Accounts and installs',
		group: 'ai',
		keywords: ['claude', 'codex', 'copilot', 'grok', 'grok build', 'cursor', 'opencode', 'qwen', 'pi', 'gemini', 'openai', 'anthropic', 'api key', 'login', 'sign in', 'account', 'provider', 'subscription', 'oauth', 'engine', 'engines', 'coding agent', 'stack', 'install', 'runtime', 'tools', 'chrome', 'chromium', 'preview pack']
	},
	{
		id: 'usage',
		label: 'Usage',
		icon: 'lucide:battery-medium',
		description: 'Spend, limits and budgets',
		group: 'ai',
		keywords: ['tokens', 'cost', 'spend', 'billing', 'quota', 'limit', 'budget', 'credits', 'rate limit', 'price']
	},
	{
		id: 'memory',
		label: 'Memory',
		icon: 'lucide:brain',
		description: 'What gets remembered',
		group: 'ai',
		keywords: ['remember', 'recall', 'knowledge', 'graph', 'forget', 'privacy', 'learned']
	},
	{
		id: 'permissions',
		label: 'Permissions',
		icon: 'lucide:shield-check',
		description: 'Per-agent tool allow/deny',
		group: 'ai',
		keywords: ['allow', 'deny', 'tools', 'approve', 'block', 'allowlist', 'security', 'sandbox']
	},
	{
		id: 'git',
		label: 'Git',
		icon: 'lucide:git-branch',
		description: 'Accounts, SSH keys, commits',
		group: 'connections',
		keywords: ['github', 'gitlab', 'gitea', 'bitbucket', 'login', 'sign in', 'token', 'author', 'email', 'identity', 'credentials', 'git accounts', 'ssh', 'ssh key', 'ssh-keygen', 'public key', 'id_rsa', 'id_ed25519', 'fingerprint', 'authorized_keys', 'ssh-agent', 'signing', 'deploy key', 'commit message', 'branch name', 'ai commit', 'conventional commits']
	},
	{
		id: 'chat-apps',
		label: 'Chat Apps',
		icon: 'lucide:send',
		description: 'Control Clopen from Telegram',
		group: 'connections',
		keywords: ['telegram', 'bot', 'messaging', 'mobile', 'remote control', 'chat app']
	},
	{
		id: 'tunnel',
		label: 'Tunnel',
		icon: 'lucide:globe',
		description: 'Cloudflare tunnel services',
		group: 'connections',
		keywords: ['cloudflare', 'domain', 'public url', 'expose', 'cloudflared']
	},
	{
		id: 'file-shares',
		label: 'File Shares',
		icon: 'lucide:link',
		description: 'Links that expose a single file',
		group: 'connections',
		keywords: ['share', 'link', 'public link', 'download link', 'expose file']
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
		id: 'mobile-dev',
		label: 'Mobile Development',
		icon: 'lucide:smartphone',
		description: 'Flutter, Android tools & emulators',
		group: 'system',
		keywords: ['mobile', 'flutter', 'fvm', 'android', 'emulator', 'avd', 'sdk', 'java', 'jdk', 'path', 'licenses', 'developer tools']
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
	activeSection: 'models',
	enginesTab: 'accounts',
	gitTab: 'services',
	modelsFocus: null,
	engineFocus: null,
	installFocus: null,
	accountFix: null
});

// Helper functions
export function openSettingsModal(section: SettingsSection = 'models') {
	settingsModalState.isOpen = true;
	settingsModalState.activeSection = section;
}

export function closeSettingsModal() {
	settingsModalState.isOpen = false;
}

export function setActiveSection(section: SettingsSection) {
	settingsModalState.activeSection = section;
}

/** Open Settings → Models with one job's row unfolded. */
export function openModelsFor(job: ModelJob) {
	settingsModalState.modelsFocus = job;
	openSettingsModal('models');
}

/** Open Settings → Git on one of its parts. */
export function openGitSettings(tab: GitTab) {
	settingsModalState.gitTab = tab;
	openSettingsModal('git');
}

/** Open Settings → Agents on one engine: its accounts, or its installer when it is missing. */
export function openEngineSettings(engine: EngineType) {
	settingsModalState.engineFocus = engine;
	settingsModalState.enginesTab = 'accounts';
	openSettingsModal('engines');
}

/** Open Settings → Agents → Install, optionally on one entry, unfolded. */
export function openInstallSettings(entry: SettingsModalState['installFocus'] = null) {
	settingsModalState.installFocus = entry;
	settingsModalState.enginesTab = 'install';
	openSettingsModal('engines');
}

/** Open Settings → Agents on one account, with its sign-in (or key) form already started. */
export function openAccountFix(engine: EngineType, accountId: number) {
	settingsModalState.accountFix = { engine, accountId };
	openEngineSettings(engine);
}

/** Called by an engine panel once it has started the requested fix. */
export function clearAccountFix() {
	settingsModalState.accountFix = null;
}

/** Called by AIEnginesSettings after consuming the focus request. */
export function clearEngineFocus() {
	settingsModalState.engineFocus = null;
}
