/**
 * Command Palette action registry — SSOT for the palette's "Actions" and
 * "Quick Settings" categories. Add a command here and it shows up in the
 * Command Palette; give it a `control` instead of `run` and it renders as an
 * inline switch, segmented choice or slider the user adjusts without leaving
 * the palette.
 */

import { DEFAULT_FONT_SIZE } from '$frontend/utils/base-font-size';
import type { IconName } from '$shared/types/ui/icons';
import { setTab, type NotesTab } from '$frontend/stores/features/notes.svelte';
import { projectState } from '$frontend/stores/core/projects.svelte';
import { newUntitledFile } from '$frontend/stores/ui/file-peek.svelte';
import { startNewChat } from '$frontend/services/project/project-actions';
import {
	workspaceState,
	toggleNavigator,
	resetToDefault,
	showPanel,
	getVisiblePanels,
	closePanel,
	canClosePanel,
	isMobileViewport,
	openPanel,
	PANEL_OPTIONS,
	type PanelId
} from '$frontend/stores/ui/workspace.svelte';
import { themeStore, themes, setManualTheme, useSystemTheme } from '$frontend/stores/ui/theme.svelte';
import { settings, updateSettings, applyFontSize } from '$frontend/stores/features/settings.svelte';
import { openLibrary } from '$frontend/stores/ui/library-modal.svelte';
import { openGitSettings, openInstallSettings, openSettingsModal } from '$frontend/stores/ui/settings-modal.svelte';
import { checkForUpdate, openWhatsNew } from '$frontend/stores/ui/update.svelte';
import {
	openNewProjectDialog,
	openRemoteAccessDialog,
	openTunnelDialog,
	openDbClientDialog,
	openSshClientDialog,
	openPortsDialog,
	openContainersDialog,
	openMemoryDialog,
	openNotesDialog,
	openDeploymentsDialog,
	openMobileDevDialog
} from '$frontend/stores/ui/quick-panels.svelte';
import { openChatSearch } from '$frontend/stores/ui/chat-search.svelte';
import { sessionState } from '$frontend/stores/core/sessions.svelte';
import { aiChangesState } from '$frontend/stores/features/ai-changes.svelte';
import { openAiChanges } from '$frontend/stores/ui/ai-changes-modal.svelte';
import { authStore } from '$frontend/stores/features/auth.svelte';
import { gitHostingStore, type GitHostingIntent } from '$frontend/stores/features/git-hosting.svelte';
import { openHostConnect } from '$frontend/stores/ui/host-connect.svelte';

/** Bring the Git panel up, then hand it the intent — it owns the dialogs. */
function askGitPanel(intent: GitHostingIntent): void {
	showPanel('git');
	gitHostingStore.request(intent);
}

/** On/off switch. Enter flips it; ← turns it off, → on. */
export interface ToggleControl {
	type: 'toggle';
	checked: boolean;
	disabled?: boolean;
	set: (on: boolean) => void;
}

/** Segmented choice. Enter cycles forward; ←/→ step through the options. */
export interface ChoiceControl {
	type: 'choice';
	value: string;
	options: { value: string; label: string; icon?: IconName }[];
	set: (value: string) => void;
}

/** Slider. ←/→ move one step; a reset button shows when off its default. */
export interface RangeControl {
	type: 'range';
	value: number;
	min: number;
	max: number;
	step: number;
	defaultValue?: number;
	format: (value: number) => string;
	set: (value: number) => void;
}

export type CommandControl = ToggleControl | ChoiceControl | RangeControl;

interface CommandBase {
	id: string;
	/**
	 * A control's label names the setting ("Theme"), never its state — the
	 * control shows the state, and a fixed name keeps "dark mode" and "light
	 * mode" finding the same row whichever is on.
	 */
	label: string;
	description: string;
	icon: IconName;
	keywords?: string[];
}

export type CommandAction = CommandBase &
	(
		| { run: () => void | Promise<void>; control?: undefined }
		| { control: CommandControl; run?: undefined }
	);

// Font size bounds mirror the Appearance settings slider so the palette and the
// slider can't drift out of sync. Default matches AppSettings.fontSize.
const FONT_SIZE_MIN = 8;
const FONT_SIZE_MAX = 24;
const FONT_SIZE_DEFAULT = DEFAULT_FONT_SIZE;

/** Set the base font size (clamped) and persist it — mirrors AppearanceSettings. */
function setFontSize(size: number): void {
	const clamped = Math.max(FONT_SIZE_MIN, Math.min(FONT_SIZE_MAX, size));
	applyFontSize(clamped);
	updateSettings({ fontSize: clamped });
}

/** What people call each panel, beyond its title. */
const PANEL_KEYWORDS: Record<PanelId, string[]> = {
	chat: ['chat', 'assistant', 'ai', 'agent', 'conversation', 'prompt'],
	files: ['files', 'explorer', 'file tree', 'folders', 'editor', 'code'],
	git: ['git', 'source control', 'scm', 'changes', 'commit', 'branch', 'diff', 'version control'],
	terminal: ['terminal', 'shell', 'console', 'command line', 'cli', 'bash', 'zsh', 'powershell'],
	preview: ['preview', 'browser', 'web', 'localhost', 'website', 'page', 'devtools']
};

/** One command per panel, worded for what it will do from the current layout. */
function panelActions(): CommandAction[] {
	const mobile = isMobileViewport();
	const inLayout = getVisiblePanels(workspaceState.layout);
	const actions: CommandAction[] = [];

	for (const panel of PANEL_OPTIONS) {
		const keywords = [...PANEL_KEYWORDS[panel.id], 'panel', 'show', 'hide', 'open', 'close'];
		if (mobile) {
			if (workspaceState.activeMobilePanel === panel.id) continue;
			actions.push({
				id: `panel-${panel.id}`,
				label: `Go to ${panel.title}`,
				description: `Switch to the ${panel.title} panel`,
				icon: panel.icon,
				keywords,
				run: () => openPanel(panel.id)
			});
			continue;
		}

		const onScreen = inLayout.includes(panel.id) && !workspaceState.panels[panel.id].minimized;
		if (!onScreen) {
			actions.push({
				id: `panel-${panel.id}`,
				label: `Show ${panel.title} Panel`,
				description: inLayout.includes(panel.id)
					? `Restore the ${panel.title} panel`
					: `Add the ${panel.title} panel to this layout`,
				icon: panel.icon,
				keywords,
				run: () => openPanel(panel.id)
			});
		} else if (canClosePanel()) {
			// The last panel on screen can't close, so it gets no command at all.
			actions.push({
				id: `panel-${panel.id}`,
				label: `Hide ${panel.title} Panel`,
				description: `Remove the ${panel.title} panel from this layout`,
				icon: 'lucide:eye-off',
				keywords,
				run: () => {
					closePanel(panel.id);
				}
			});
		}
	}
	return actions;
}

/**
 * Actions visible right now — gated by the current project context.
 *
 * Only real preferences (what Settings → Appearance/Notifications holds) get a
 * `control` and land in Quick Settings. Workspace and viewer state — panels,
 * the sidebar, how diffs are laid out — stay plain actions worded for what
 * they will do ("Hide Terminal Panel"), with keywords covering both states so
 * either word finds them.
 */
/** The Notes & Tasks window, on the tab that was asked for. */
function openNotes(tab: NotesTab): void {
	setTab(tab);
	openNotesDialog();
}

export function getCommandActions(): CommandAction[] {
	const actions: CommandAction[] = [];
	const project = projectState.currentProject;
	const mobile = isMobileViewport();

	// ── Workspace ───────────────────────────────────────────────────────────
	actions.push({
		id: 'new-project',
		label: 'New Project',
		description: 'Add a project from a folder on disk',
		icon: 'lucide:folder-plus',
		keywords: ['add', 'create', 'open', 'folder', 'import', 'workspace', 'repository', 'clone'],
		run: openNewProjectDialog
	});

	if (project) {
		actions.push({
			id: 'new-chat-session',
			label: 'New Chat',
			description: `Start a new chat in ${project.name}`,
			icon: 'lucide:message-square-plus',
			keywords: ['chat', 'session', 'new', 'conversation', 'thread', 'clear', 'fresh', 'start over', 'ask ai'],
			run: () => startNewChat(project.id)
		});

		if (sessionState.currentSession && (sessionState.messages.length > 0 || sessionState.hasMessageHistory)) {
			actions.push({
				id: 'search-chat',
				label: 'Search in This Chat',
				description: 'Find a message in the chat that is open',
				icon: 'lucide:search',
				keywords: ['find', 'search', 'message', 'chat', 'conversation', 'text', 'look up'],
				run: () => {
					showPanel('chat');
					openChatSearch();
				}
			});
		}

		actions.push({
			id: 'new-untitled-file',
			label: 'New Untitled File',
			description: 'Start typing now, choose where to save it later',
			icon: 'lucide:file-plus',
			keywords: ['new file', 'create', 'untitled', 'scratch', 'blank', 'empty', 'editor', 'draft', 'temporary'],
			run: newUntitledFile
		});

		const changes = aiChangesState.net;
		if (changes.filesChanged > 0) {
			const files = changes.filesChanged === 1 ? '1 file' : `${changes.filesChanged} files`;
			actions.push({
				id: 'review-chat-changes',
				label: 'Review Changes from This Chat',
				description: `${files} · +${changes.insertions} −${changes.deletions}`,
				icon: 'lucide:file-diff',
				keywords: ['changes', 'diff', 'review', 'edits', 'modified', 'ai changes', 'what changed', 'undo', 'revert'],
				run: () => openAiChanges()
			});
		}

		actions.push(...panelActions());
	}

	if (!mobile) {
		const collapsed = workspaceState.navigatorCollapsed;
		actions.push({
			id: 'toggle-sidebar',
			label: collapsed ? 'Expand Sidebar' : 'Collapse Sidebar',
			description: collapsed ? 'Show the project navigator' : 'Hide the project navigator',
			icon: collapsed ? 'lucide:panel-left-open' : 'lucide:panel-left-close',
			keywords: ['sidebar', 'navigator', 'projects list', 'collapse', 'expand', 'hide', 'show', 'toggle'],
			run: toggleNavigator
		});
	}

	// Layout presets are intentionally NOT exposed as palette commands — they live
	// in the dedicated Layout Presets menu, and listing all of them here just
	// clutters search. Only "Reset Layout" stays as a quick utility.
	if (project && !mobile) {
		actions.push({
			id: 'reset-layout',
			label: 'Reset Layout',
			description: 'Restore the default panel arrangement',
			icon: 'lucide:rotate-ccw',
			keywords: ['layout', 'default', 'reset', 'panel', 'restore', 'arrangement', 'split'],
			run: resetToDefault
		});
	}

	// ── Quick settings (inline controls) ────────────────────────────────────
	const dark = themeStore.isDark;
	const themeValue = themeStore.followsSystem ? 'system' : dark ? 'dark' : 'light';
	actions.push({
		id: 'theme',
		label: 'Theme',
		description: themeStore.followsSystem
			? `Following this device — ${dark ? 'dark' : 'light'} right now`
			: dark
				? 'Dark mode'
				: 'Light mode',
		icon: dark ? 'lucide:moon' : 'lucide:sun',
		keywords: [
			'theme', 'dark mode', 'light mode', 'night mode', 'day mode', 'system theme', 'auto',
			'appearance', 'color scheme', 'toggle'
		],
		control: {
			type: 'choice',
			value: themeValue,
			options: [
				{ value: 'light', label: 'Light', icon: 'lucide:sun' },
				{ value: 'dark', label: 'Dark', icon: 'lucide:moon' },
				{ value: 'system', label: 'System', icon: 'lucide:monitor' }
			],
			set: (value) => {
				if (value === 'system') useSystemTheme();
				else setManualTheme(value === 'dark' ? themes[1] : themes[0]);
			}
		}
	});

	actions.push({
		id: 'font-size',
		label: 'Font Size',
		description: settings.fontSize === FONT_SIZE_DEFAULT ? 'Default size' : `Default is ${FONT_SIZE_DEFAULT}px`,
		icon: 'lucide:type',
		keywords: [
			'font', 'text size', 'bigger', 'larger', 'smaller', 'zoom in', 'zoom out', 'increase', 'decrease',
			'reset', 'scale', 'ui size'
		],
		control: {
			type: 'range',
			value: settings.fontSize,
			min: FONT_SIZE_MIN,
			max: FONT_SIZE_MAX,
			step: 1,
			defaultValue: FONT_SIZE_DEFAULT,
			format: (value) => `${value}px`,
			set: setFontSize
		}
	});

	actions.push({
		id: 'message-layout',
		label: 'Message Layout',
		description: 'How AI chat messages are displayed',
		icon: 'lucide:layout-list',
		keywords: ['message', 'chat', 'classic', 'compact', 'density', 'appearance', 'bubble', 'style'],
		control: {
			type: 'choice',
			value: settings.chatAppearance,
			options: [
				{ value: 'classic', label: 'Classic' },
				{ value: 'compact', label: 'Compact' }
			],
			set: (value) => updateSettings({ chatAppearance: value as 'classic' | 'compact' })
		}
	});

	const sound = settings.soundNotifications;
	actions.push({
		id: 'notification-sound',
		label: 'Notification Sound',
		description: sound ? 'Plays when a chat finishes' : 'Muted',
		icon: sound ? 'lucide:volume-2' : 'lucide:volume-x',
		keywords: ['sound', 'audio', 'mute', 'unmute', 'notification', 'alert', 'beep', 'silent', 'quiet'],
		control: { type: 'toggle', checked: sound, set: (on) => updateSettings({ soundNotifications: on }) }
	});

	if (sound) {
		actions.push({
			id: 'notification-volume',
			label: 'Notification Volume',
			description: 'Loudness of the notification sound',
			icon: 'lucide:volume-2',
			keywords: ['volume', 'sound', 'loud', 'quiet', 'louder', 'softer', 'audio', 'notification'],
			control: {
				type: 'range',
				value: Math.round((settings.notificationVolume ?? 1) * 100),
				min: 0,
				max: 100,
				step: 5,
				defaultValue: 100,
				format: (value) => `${value}%`,
				set: (value) => updateSettings({ notificationVolume: value / 100 })
			}
		});
	}

	// ── Diff view (viewer state, so plain actions) ──────────────────────────
	const sideBySide = settings.gitDiffSideBySide;
	actions.push({
		id: 'toggle-diff-layout',
		label: sideBySide ? 'Show Diffs Inline' : 'Show Diffs Side by Side',
		description: 'Diff layout in the Git panel and chat changes',
		icon: sideBySide ? 'lucide:rows-2' : 'lucide:columns-2',
		keywords: ['diff', 'git', 'side by side', 'split', 'inline', 'unified', 'columns', 'layout', 'compare'],
		run: () => updateSettings({ gitDiffSideBySide: !sideBySide })
	});

	const changesOnly = settings.diffChangesOnly;
	actions.push({
		id: 'toggle-diff-context',
		label: changesOnly ? 'Show Whole Files in Diffs' : 'Show Only Changed Lines in Diffs',
		description: changesOnly ? 'Unfold the lines no change touches' : 'Fold the lines no change touches',
		icon: changesOnly ? 'lucide:unfold-vertical' : 'lucide:fold-vertical',
		keywords: ['diff', 'fold', 'unfold', 'collapse', 'expand', 'unchanged', 'context', 'full file', 'whole file', 'changes only'],
		run: () => updateSettings({ diffChangesOnly: !changesOnly })
	});

	// ── Tools (mirrors the More Tools menu) ─────────────────────────────────
	actions.push({
		id: 'remote-access',
		label: 'Remote Access',
		description: 'Share a link to reach this Clopen',
		icon: 'lucide:radio',
		keywords: ['share', 'device', 'link', 'qr', 'qr code', 'pair', 'phone', 'mobile', 'tablet', 'another device'],
		run: openRemoteAccessDialog
	});

	actions.push({
		id: 'public-tunnel',
		label: 'Public Tunnel',
		description: 'Expose a local port via Cloudflare',
		icon: 'lucide:cloud-upload',
		keywords: ['cloudflare', 'expose', 'port', 'public url', 'domain', 'share', 'localhost', 'ngrok', 'tunnel'],
		run: openTunnelDialog
	});

	actions.push({
		id: 'db-client',
		label: 'DB Client',
		description: 'Connect to a database',
		icon: 'lucide:database',
		keywords: ['sql', 'database', 'query', 'table', 'postgres', 'postgresql', 'mysql', 'mariadb', 'sqlite', 'mongodb', 'redis', 'mssql'],
		run: openDbClientDialog
	});

	actions.push({
		id: 'ssh-client',
		label: 'SSH Client',
		description: 'Open a shell, browse files, forward a port',
		icon: 'lucide:server',
		keywords: ['ssh', 'shell', 'sftp', 'remote', 'server', 'vps', 'tunnel', 'port forward', 'host'],
		run: openSshClientDialog
	});

	actions.push({
		id: 'ports',
		label: 'Ports',
		description: 'What is listening on this machine, and how to stop it',
		icon: 'lucide:cable',
		keywords: ['port', 'listening', 'process', 'kill', 'netstat', 'lsof', 'in use', 'occupied', 'address already in use'],
		run: openPortsDialog
	});

	actions.push({
		id: 'containers',
		label: 'Containers',
		description: 'Docker and Podman on this machine — logs, shell, start and stop',
		icon: 'lucide:container',
		keywords: ['docker', 'podman', 'container', 'compose', 'image', 'volume', 'logs', 'exec'],
		run: openContainersDialog
	});

	actions.push({
		id: 'memory',
		label: 'Memory',
		description: 'What this workspace has learned',
		icon: 'lucide:brain',
		keywords: ['memory', 'remember', 'recall', 'knowledge', 'graph', 'learned', 'facts', 'forget'],
		run: openMemoryDialog
	});

	actions.push({
		id: 'notes',
		label: 'Notes',
		description: 'Project and global notes with images',
		icon: 'lucide:sticky-note',
		keywords: ['note', 'notes', 'memo', 'scratchpad', 'jot', 'sticky', 'write', 'checklist'],
		run: () => openNotes('notes')
	});

	actions.push({
		id: 'tasks',
		label: 'Tasks',
		description: 'Plan and follow work on a board',
		icon: 'lucide:square-kanban',
		keywords: ['task', 'tasks', 'todo', 'to do', 'board', 'kanban', 'plan', 'notes'],
		run: () => openNotes('tasks')
	});

	actions.push({
		id: 'deployments',
		label: 'Deployments',
		description: 'Builds, logs and what is live',
		icon: 'lucide:rocket',
		keywords: ['deploy', 'deployment', 'build', 'release', 'ship', 'hosting', 'production', 'live', 'logs', 'vercel', 'netlify', 'railway', 'render', 'coolify'],
		run: () => openDeploymentsDialog()
	});

	actions.push({
		id: 'mobile-dev',
		label: 'Mobile Dev',
		description: 'Run Flutter projects on Android emulators',
		icon: 'lucide:smartphone',
		keywords: ['mobile', 'android', 'flutter', 'emulator', 'avd', 'sdk', 'device'],
		run: openMobileDevDialog
	});
	actions.push({
		id: 'mobile-dev-setup',
		label: 'Mobile development setup',
		description: 'Manage Flutter SDKs, Android tools, Java, and PATH',
		icon: 'lucide:hammer',
		keywords: ['settings', 'stack', 'flutter', 'fvm', 'android', 'sdk', 'java', 'jdk', 'path', 'licenses'],
		run: () => openInstallSettings('mobile-dev')
	});

	// ── Git hosting ─────────────────────────────────────────────────────────
	if (project) {
		const service = gitHostingStore.providerName;
		const noun = gitHostingStore.prNoun;
		if (gitHostingStore.context && gitHostingStore.remotes.length === 0) {
			actions.push({
				id: 'git-publish',
				label: 'Publish Repository',
				description: 'Create it on GitHub, GitLab or another service and push',
				icon: 'lucide:cloud-upload',
				keywords: ['github', 'gitlab', 'create repo', 'remote', 'push', 'new repository'],
				run: () => askGitPanel('publish')
			});
		}
		if (gitHostingStore.hasItems) {
			actions.push({
				id: 'git-open-pr',
				label: `Open ${noun.short} for This Branch`,
				description: `The ${noun.long} for the current branch on ${service}, or a new one`,
				icon: 'lucide:git-pull-request',
				keywords: ['pull request', 'merge request', 'pr', 'mr', 'review', service?.toLowerCase() ?? ''],
				run: () => askGitPanel('open-pr')
			});
			actions.push({
				id: 'git-search-items',
				label: `Search Issues & ${noun.short}s`,
				description: `Issues and ${noun.long}s on ${service}`,
				icon: 'lucide:circle-dot',
				keywords: ['issue', 'pull request', 'merge request', 'ticket', 'bug', service?.toLowerCase() ?? ''],
				run: () => askGitPanel('show-host')
			});
		}
	}

	actions.push({
		id: 'git-connect-host',
		label: 'Connect GitHub, GitLab or Another Git Service',
		description: 'GitHub, GitLab, Gitea or Bitbucket — from gh/glab, the browser, or a token',
		icon: 'lucide:plug',
		keywords: ['github', 'gitlab', 'gitea', 'forgejo', 'bitbucket', 'login', 'sign in', 'token', 'gh', 'glab'],
		run: () => openHostConnect()
	});

	// ── App ─────────────────────────────────────────────────────────────────
	actions.push({
		id: 'open-library',
		label: 'Open Library',
		description: 'Skills, subagents, instructions, integrations, and profiles',
		icon: 'lucide:library',
		keywords: ['library', 'artifacts', 'skills', 'mcp', 'integrations', 'extensions'],
		run: () => openLibrary()
	});

	actions.push({
		id: 'open-settings',
		label: 'Open Settings',
		description: 'Models, agents, appearance, and more',
		icon: 'lucide:settings',
		keywords: ['settings', 'preferences', 'config', 'configuration', 'options'],
		run: () => openSettingsModal()
	});

	actions.push({
		id: 'ssh-keys',
		label: 'SSH Keys',
		description: 'Create or import keys for GitHub and servers',
		icon: 'lucide:key-round',
		keywords: ['ssh', 'ssh key', 'ssh-keygen', 'public key', 'id_ed25519', 'id_rsa', 'deploy key'],
		run: () => openGitSettings('ssh-keys')
	});

	actions.push({
		id: 'install-tools',
		label: 'Install Agents and Tools',
		description: 'Agents, Git, Chrome and the preview pack',
		icon: 'lucide:download',
		keywords: ['install', 'stack', 'agent', 'engine', 'runtime', 'chrome', 'chromium', 'git', 'preview pack'],
		run: () => openInstallSettings()
	});

	actions.push({
		id: 'check-for-updates',
		label: 'Check for Updates',
		description: 'Look for a newer version of Clopen',
		icon: 'lucide:refresh-cw',
		keywords: ['update', 'upgrade', 'version', 'release', 'latest'],
		run: () => {
			openSettingsModal('system');
			void checkForUpdate();
		}
	});

	actions.push({
		id: 'whats-new',
		label: "What's New in Clopen",
		description: 'Release notes for the latest versions',
		icon: 'lucide:sparkles',
		keywords: ['release notes', 'changelog', 'changes', 'version', 'news'],
		run: () => openWhatsNew()
	});

	actions.push({
		id: 'support-clopen',
		label: 'Support Clopen',
		description: 'Donate to fund development',
		icon: 'lucide:heart',
		keywords: ['donate', 'donation', 'sponsor', 'fund', 'crypto', 'bitcoin', 'ethereum', 'usdt', 'solana', 'saweria'],
		run: () => openSettingsModal('support')
	});

	// Without sign-in there is no session to end — logging out would just log
	// straight back in.
	if (!authStore.isNoAuth && authStore.isAuthenticated) {
		actions.push({
			id: 'sign-out',
			label: 'Sign Out',
			description: authStore.currentUser?.name
				? `Sign ${authStore.currentUser.name} out of this device`
				: 'Sign out of this device',
			icon: 'lucide:log-out',
			keywords: ['sign out', 'log out', 'logout', 'signout', 'exit', 'lock', 'account'],
			run: () => authStore.logout()
		});
	}

	return actions;
}
