import type { EngineType } from '$shared/types/unified';
import type { CommitMessageFormat } from '$shared/types/git';

export interface CommitMessageConfig {
	style: 'concise' | 'technical' | 'descriptive';
	subjectLength: 50 | 72 | 100;
	allowedTypes: string;
	context: string;
}

export interface BranchNameConfig {
	maxWords: 1 | 2 | 3;
	allowedPrefixes: string;
	context: string;
}

/**
 * The model a background job (commit messages, the Library's AI authoring) runs
 * on. Read and written only by `$frontend/stores/features/model-jobs.svelte`.
 */
export interface JobModelSettings {
	/** True: the engine and model below. False: `fallback`. */
	useCustomModel: boolean;
	/**
	 * What runs the job while no model of its own is picked. Missing in settings
	 * saved before the free model was a choice, and then means 'chat', which is
	 * what those jobs ran on: a diff must not start going to another provider
	 * because of an update.
	 */
	fallback?: 'free' | 'chat';
	engine: EngineType;
	/** The backend re-derives it (`backend/engine/resolve-model.ts`); a hint only. */
	provider: string;
	modelId: string;
	modelName: string;
}

/** AI commit message generator settings */
export interface CommitGeneratorSettings extends JobModelSettings {
	format: CommitMessageFormat;
	/** Separator between prefix and generated description, e.g. '/', '#', '-'. */
	branchSeparator: string;
	commitConfig: CommitMessageConfig;
	branchConfig: BranchNameConfig;
}

/** Per-user settings (stored per user) */
export interface AppSettings {
	selectedEngine: EngineType;
	selectedProvider: string;
	selectedModelId: string;
	selectedModelName: string;
	/** Remembers the last selected model per engine so switching engines preserves choices */
	engineModelMemory: Record<string, { provider: string; id: string; name: string }>;
	autoSave: boolean;
	theme: 'light' | 'dark' | 'system';
	soundNotifications: boolean;
	/** Sound id — preset id (e.g. 'default', 'chime') or 'custom' for the user-uploaded file. */
	notificationSound: string;
	/** Playback volume, 0..1. Default: 1. */
	notificationVolume: number;
	pushNotifications: boolean;
	layoutPresetVisibility: Record<string, boolean>;
	/** Base font size in pixels (8–24). Default: 15. */
	fontSize: number;
	/** Chat message appearance variant. Default: 'classic'. */
	chatAppearance: 'classic' | 'compact';
	/** Git diff viewer layout — true = side-by-side (2 columns), false = inline (1 column). Default: true. */
	gitDiffSideBySide: boolean;
	/**
	 * Issue/pull-request diff layout. Default: false (inline, 1 column).
	 *
	 * Separate from the Git panel's: a review diff shares its pane with a file
	 * tree and a header, so two columns start narrow, and reading someone
	 * else's change is mostly reading the new side.
	 */
	workDiffSideBySide: boolean;
	/**
	 * Whole-file diffs (a chat's changes) fold the lines no change touches,
	 * keeping a little context around each change. Default: true.
	 */
	diffChangesOnly: boolean;
	/** AI commit message generator configuration */
	commitGenerator: CommitGeneratorSettings;
	/** AI authoring model for artifact generation (optional; falls back to assistant model) */
	artifactGenerator?: JobModelSettings;
	/** Pinned model IDs — shown at top of provider group in model picker */
	pinnedModels: string[];
	/**
	 * Per-model reasoning/thinking level defaults, keyed by model id. Stores the
	 * native level token (e.g. 'high'). Seeds new sessions and remembers the last
	 * level chosen per model. Absent key → use the engine/model default.
	 */
	reasoningDefaults: Record<string, string>;
	/** How the preview browser's screenshot button captures and saves. */
	previewScreenshot: PreviewScreenshotSettings;
}

/** Preview browser screenshot preferences, remembered per user. */
export interface PreviewScreenshotSettings {
	/** Format for downloads and saves. Copies are always PNG — clipboards take nothing else. */
	format: 'png' | 'jpeg';
	/** JPEG quality, 1–100. */
	quality: number;
	/** Capture the whole scrollable page instead of what is on screen. */
	fullPage: boolean;
	/** Draw the device mockup around an on-screen capture. */
	deviceFrame: boolean;
	/** Workspace-relative folder that "Save to project" writes into. */
	folder: string;
}

/** Authentication mode */
export type AuthMode = 'none' | 'required';

/** System-wide settings, shared by every device */
export interface SystemSettings {
	/** Authentication mode: 'none' = single user no login, 'required' = multi-user with login. Default: 'required'. */
	authMode: AuthMode;
	/**
	 * Setup wizard state — the authoritative marker.
	 * 'pending' is only written by a fresh install that entered the wizard; an
	 * install with users and no marker at all is treated (and recorded) as
	 * complete. Read server-side via `auth:status`, never decided by the client.
	 */
	onboarding?: 'pending' | 'complete';
	/**
	 * Legacy boolean mirror of `onboarding`, still written so an older build
	 * downgraded onto the same database keeps recognising a completed setup.
	 */
	onboardingComplete: boolean;
	/** Restrict folder browser to only these base paths. Empty = no restriction. */
	allowedBasePaths: string[];
	/** Automatically update to the latest version when available. Default: false. */
	autoUpdate: boolean;
	/** Session lifetime in days. Default: 30. */
	sessionLifetimeDays: number;
	/**
	 * Public base URL Remote Access share links are built against (e.g.
	 * https://clopen.example.com). Set for VPS/reverse-proxy deployments where the
	 * app is already reachable on a domain; when empty, Remote Access falls back to
	 * the current origin or a Cloudflare quick tunnel. Default: '' (unset).
	 */
	publicBaseUrl?: string;
	/** Latest version the "What's New" preview dialog has been dismissed for. Default: '' (never dismissed). */
	lastSeenReleaseNotesVersion?: string;
}
