import { randomUUID } from 'node:crypto';
import {
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { getDatabase } from '$backend/database';
import type { DatabaseConnection } from '$shared/types/database/connection';
import { settingsQueries } from '$backend/database/queries';
import { profileQueries, PROFILE_ITEM_TYPES, type ProfileItemType } from '$backend/database/queries/profile-queries';
import { skillSettingsQueries } from '$backend/database/queries/skill-queries';
import { ARTIFACT_ENGINES, type ArtifactEngine } from '$backend/artifacts/types';
import { skillCatalog } from '$backend/skills/catalog';
import { getSharedSkillsDir } from '$backend/skills/locations';
import { getGitSyncDataDir } from './paths';
import { getUserHomeDir } from '$backend/utils/paths';
import { skillService } from '$backend/skills/service';
import type { AppSettings } from '$shared/types/stores/settings';

const FORMAT = 'clopen-portable-config';
const VERSION = 3;
const MANIFEST_FILE = 'clopen-sync.json';
const SETTINGS_FILE = 'settings.json';
const PROFILES_DIR = 'profiles';
const SKILLS_DIR = 'skills';
const RULES_DIR = 'rules';
const SKILL_SETTINGS_FILE = 'skill-settings.json';
const MAX_JSON_BYTES = 2 * 1024 * 1024;
export const MAX_SKILL_FILE_BYTES = 16 * 1024 * 1024;
export const MAX_SKILL_TREE_BYTES = 128 * 1024 * 1024;
const MAX_SKILL_FILES = 5000;

const PORTABLE_SETTINGS_KEYS = [
	'selectedEngine', 'selectedProvider', 'selectedModelId', 'selectedModelName', 'engineModelMemory',
	'autoSave', 'theme', 'soundNotifications', 'notificationSound', 'notificationVolume', 'pushNotifications',
	'layoutPresetVisibility', 'fontSize', 'chatAppearance', 'gitDiffSideBySide', 'workDiffSideBySide',
	'diffChangesOnly', 'commitGenerator', 'artifactGenerator', 'pinnedModels', 'reasoningDefaults', 'previewScreenshot'
] as const satisfies readonly (keyof AppSettings)[];

export interface PortableProfile {
	slug: string;
	name: string;
	description: string;
	items: Record<ProfileItemType, string[]>;
}

export interface PortableSkillSettings {
	slug: string;
	enabled: boolean;
	engines: string[];
}

export interface PortableSnapshot {
	settings: Partial<AppSettings>;
	profiles: PortableProfile[];
	skillSettings: PortableSkillSettings[];
	skillFiles: Map<string, Buffer>;
	ruleFiles: Map<string, Buffer>;
	rulesIncluded: boolean;
	skippedSensitive: number;
}

export interface PortableExportResult {
	filesWritten: number;
	skippedSensitive: number;
	skippedSymlinks: number;
}

interface PortableManifest {
	format: typeof FORMAT;
	version: typeof VERSION;
}

interface ProfileJoinRow {
	slug: string;
	name: string;
	description: string;
	artifact_type: ProfileItemType | null;
	ref: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function boundedString(value: unknown, max = 16_000): string | null {
	return typeof value === 'string' && value.length <= max ? value : null;
}

function stringArray(value: unknown, maxItems = 2000): string[] | null {
	if (!Array.isArray(value) || value.length > maxItems || value.some(item => typeof item !== 'string' || item.length > 16_000)) return null;
	return [...new Set(value as string[])];
}

function recordOfBooleans(value: unknown): Record<string, boolean> | null {
	if (!isRecord(value) || Object.keys(value).length > 1000) return null;
	const result: Record<string, boolean> = {};
	for (const [key, item] of Object.entries(value)) {
		if (key.length > 500 || typeof item !== 'boolean') return null;
		result[key] = item;
	}
	return result;
}

function recordOfStrings(value: unknown): Record<string, string> | null {
	if (!isRecord(value) || Object.keys(value).length > 1000) return null;
	const result: Record<string, string> = {};
	for (const [key, item] of Object.entries(value)) {
		if (key.length > 500 || typeof item !== 'string' || item.length > 2000) return null;
		result[key] = item;
	}
	return result;
}

function safeModelMemory(value: unknown): AppSettings['engineModelMemory'] | null {
	if (!isRecord(value) || Object.keys(value).length > 1000) return null;
	const result: AppSettings['engineModelMemory'] = {};
	for (const [key, item] of Object.entries(value)) {
		if (!isRecord(item)) return null;
		const provider = boundedString(item.provider, 1000);
		const id = boundedString(item.id, 1000);
		const name = boundedString(item.name, 1000);
		if (provider === null || id === null || name === null) return null;
		result[key] = { provider, id, name };
	}
	return result;
}

function safeCommitGenerator(value: unknown): AppSettings['commitGenerator'] | undefined {
	if (!isRecord(value)) return undefined;
	const commitConfig = isRecord(value.commitConfig) ? value.commitConfig : {};
	const branchConfig = isRecord(value.branchConfig) ? value.branchConfig : {};
	const engine = boundedString(value.engine, 100);
	const style = boundedString(commitConfig.style, 32);
	const subjectLength = commitConfig.subjectLength;
	const maxWords = branchConfig.maxWords;
	const format = boundedString(value.format, 32);
	if (typeof value.useCustomModel !== 'boolean' || !engine || (format !== 'single-line' && format !== 'multi-line')) return undefined;
	if (style !== 'concise' && style !== 'technical' && style !== 'descriptive') return undefined;
	if (subjectLength !== 50 && subjectLength !== 72 && subjectLength !== 100) return undefined;
	if (maxWords !== 1 && maxWords !== 2 && maxWords !== 3) return undefined;
	return {
		useCustomModel: value.useCustomModel,
		engine: engine as AppSettings['commitGenerator']['engine'],
		provider: boundedString(value.provider, 1000) ?? '',
		modelId: boundedString(value.modelId, 1000) ?? '',
		modelName: boundedString(value.modelName, 1000) ?? '',
		format,
		branchSeparator: boundedString(value.branchSeparator, 16) ?? '/',
		commitConfig: {
			style,
			subjectLength,
			allowedTypes: boundedString(commitConfig.allowedTypes, 1000) ?? '',
			context: boundedString(commitConfig.context, 4000) ?? ''
		},
		branchConfig: {
			maxWords,
			allowedPrefixes: boundedString(branchConfig.allowedPrefixes, 1000) ?? '',
			context: boundedString(branchConfig.context, 4000) ?? ''
		}
	};
}

function safeArtifactGenerator(value: unknown): AppSettings['artifactGenerator'] {
	if (!isRecord(value) || typeof value.useCustomModel !== 'boolean') return undefined;
	const engine = boundedString(value.engine, 100);
	if (!engine) return undefined;
	return {
		useCustomModel: value.useCustomModel,
		engine: engine as NonNullable<AppSettings['artifactGenerator']>['engine'],
		provider: boundedString(value.provider, 1000) ?? '',
		modelId: boundedString(value.modelId, 1000) ?? '',
		modelName: boundedString(value.modelName, 1000) ?? ''
	};
}

function safeScreenshot(value: unknown): AppSettings['previewScreenshot'] | null {
	if (!isRecord(value)) return null;
	const format = value.format;
	const quality = value.quality;
	const folder = boundedString(value.folder, 2000);
	if ((format !== 'png' && format !== 'jpeg') || typeof quality !== 'number' || !Number.isFinite(quality)) return null;
	if (typeof value.fullPage !== 'boolean' || typeof value.deviceFrame !== 'boolean' || folder === null) return null;
	if (folder.split(/[\\/]/).some(part => part === '..') || folder.startsWith('/') || /^[A-Za-z]:/.test(folder)) return null;
	return { format, quality: Math.max(1, Math.min(100, Math.round(quality))), fullPage: value.fullPage, deviceFrame: value.deviceFrame, folder };
}

/** Keep only AppSettings fields; never serialize system settings or arbitrary user-state blobs. */
export function sanitizePortableSettings(value: unknown): Partial<AppSettings> {
	if (!isRecord(value)) throw new Error('Portable settings must be a JSON object.');
	const encoded = JSON.stringify(value);
	if (Buffer.byteLength(encoded) > MAX_JSON_BYTES) throw new Error('Portable settings file is too large.');
	const result: Partial<AppSettings> = {};
	for (const key of PORTABLE_SETTINGS_KEYS) {
		if (!(key in value)) continue;
		const item = value[key];
		switch (key) {
			case 'selectedEngine':
		case 'selectedProvider':
		case 'selectedModelId':
		case 'selectedModelName':
			case 'notificationSound': {
			const safe = boundedString(item, 1000);
				if (safe !== null && !(key === 'notificationSound' && safe === 'custom')) Object.assign(result, { [key]: safe });
			break;
		}
			case 'engineModelMemory': {
				const safe = safeModelMemory(item);
				if (safe) result.engineModelMemory = safe;
				break;
			}
			case 'autoSave':
			case 'soundNotifications':
			case 'pushNotifications':
			case 'gitDiffSideBySide':
			case 'workDiffSideBySide':
			case 'diffChangesOnly':
				if (typeof item === 'boolean') Object.assign(result, { [key]: item });
				break;
			case 'theme':
				if (item === 'light' || item === 'dark' || item === 'system') result.theme = item;
				break;
			case 'notificationVolume':
				if (typeof item === 'number' && Number.isFinite(item)) result.notificationVolume = Math.max(0, Math.min(1, item));
				break;
			case 'layoutPresetVisibility': {
				const safe = recordOfBooleans(item);
				if (safe) result.layoutPresetVisibility = safe;
				break;
			}
			case 'fontSize':
				if (typeof item === 'number' && Number.isFinite(item)) result.fontSize = Math.max(10, Math.min(20, Math.round(item)));
				break;
			case 'chatAppearance':
				if (item === 'classic' || item === 'compact') result.chatAppearance = item;
				break;
			case 'commitGenerator': {
				const safe = safeCommitGenerator(item);
				if (safe) result.commitGenerator = safe;
				break;
			}
			case 'artifactGenerator': {
				const safe = safeArtifactGenerator(item);
				if (safe) result.artifactGenerator = safe;
				break;
			}
			case 'pinnedModels': {
				const safe = stringArray(item, 500);
				if (safe) result.pinnedModels = safe;
				break;
			}
			case 'reasoningDefaults': {
				const safe = recordOfStrings(item);
				if (safe) result.reasoningDefaults = safe;
				break;
			}
			case 'previewScreenshot': {
				const safe = safeScreenshot(item);
				if (safe) result.previewScreenshot = safe;
				break;
			}
		}
	}
	return result;
}

function isSensitiveName(name: string): boolean {
	const lower = name.toLowerCase();
	return /^(?:\.env(?:\..*)?|credentials?(?:\..*)?|secrets?(?:\..*)?|id_(?:rsa|ed25519))$/.test(lower)
		|| /\.(?:key|pem|p12|pfx|p8|der|jks)$/.test(lower);
}

export function isSensitivePortablePath(path: string): boolean {
	return path.replace(/\\/g, '/').split('/').some(isSensitiveName);
}

function assertSafeRelativePath(path: string): string {
	const normalized = path.replace(/\\/g, '/');
	if (!normalized || normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized) || /[\0\r\n]/.test(normalized)) throw new Error('Invalid portable file path.');
	const parts = normalized.split('/');
	if (parts.some(part => !part || part === '.' || part === '..' || isSensitiveName(part))) throw new Error(`Unsafe portable file path: ${path}`);
	return parts.join('/');
}

function walkRegularFiles(root: string, rejectUnsafe: boolean): { files: Map<string, Buffer>; skippedSymlinks: number; skippedSensitive: number } {
	const files = new Map<string, Buffer>();
	let skippedSymlinks = 0;
	let skippedSensitive = 0;
	let totalBytes = 0;
	if (!existsSync(root)) return { files, skippedSymlinks, skippedSensitive };
	const rootStat = lstatSync(root);
	if (rootStat.isSymbolicLink()) {
		if (rejectUnsafe) throw new Error('Git Sync does not accept a symlink as the skills root.');
		return { files, skippedSymlinks: 1, skippedSensitive };
	}
	if (!rootStat.isDirectory()) throw new Error('Shared skills path must be a directory.');

	const visit = (dir: string, prefix: string): void => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			if (entry.name === '.git' || entry.name === '.git.disabled' || entry.name === '.DS_Store') continue;
			const path = prefix ? `${prefix}/${entry.name}` : entry.name;
			if (isSensitiveName(entry.name)) {
				if (rejectUnsafe) throw new Error(`Git Sync repository contains a credential-like path: ${path}`);
				skippedSensitive++;
				continue;
			}
			const absolute = join(dir, entry.name);
			const stat = lstatSync(absolute);
			if (stat.isSymbolicLink()) {
				if (rejectUnsafe) throw new Error(`Portable sync does not accept symlinks: ${path}`);
				skippedSymlinks++;
				continue;
			}
			if (stat.isDirectory()) {
				visit(absolute, path);
				continue;
			}
			if (!stat.isFile()) continue;
			if (stat.size > MAX_SKILL_FILE_BYTES) throw new Error(`Skill file is too large for Git Sync: ${path}`);
			totalBytes += stat.size;
			if (totalBytes > MAX_SKILL_TREE_BYTES || files.size >= MAX_SKILL_FILES) throw new Error('Shared skills folder exceeds Git Sync limits.');
			files.set(assertSafeRelativePath(path), readFileSync(absolute));
		}
	};
	visit(root, '');
	return { files, skippedSymlinks, skippedSensitive };
}

function writeSafeText(path: string, content: string): void {
	mkdirSync(dirname(path), { recursive: true });
	if (existsSync(path)) {
		const stat = lstatSync(path);
		if (stat.isSymbolicLink() || !stat.isFile()) rmSync(path, { recursive: stat.isDirectory(), force: true });
	}
	writeFileSync(path, content, { mode: 0o600 });
}

function writeJson(path: string, value: unknown): void {
	writeSafeText(path, `${JSON.stringify(value, null, 2)}\n`);
}

function ensureSkillDirectories(root: string, relativeFile: string): string {
	const path = assertSafeRelativePath(relativeFile);
	mkdirSync(root, { recursive: true });
	let current = root;
	for (const part of path.split('/').slice(0, -1)) {
		current = join(current, part);
		if (existsSync(current)) {
			const stat = lstatSync(current);
			if (stat.isSymbolicLink() || !stat.isDirectory()) {
				throw new Error(`Cannot apply ${path}: its parent path is a symlink or not a directory.`);
			}
		} else {
			mkdirSync(current);
		}
	}
	return join(root, ...path.split('/'));
}

function settingsForUser(userId: string): Partial<AppSettings> {
	const row = settingsQueries.get(`user:${userId}:settings`);
	if (!row?.value) return {};
	let value: unknown;
	try {
		value = JSON.parse(row.value);
	} catch {
		throw new Error('Saved user settings are not valid JSON.');
	}
	return sanitizePortableSettings(value);
}

function profilesFromDatabase(): PortableProfile[] {
	const rows = getDatabase().prepare(`
		SELECT p.slug, p.name, p.description, pi.artifact_type, pi.ref
		FROM profiles p
		LEFT JOIN profile_items pi ON pi.profile_id = p.id
		ORDER BY p.slug, pi.artifact_type, pi.ref
	`).all() as ProfileJoinRow[];
	const result = new Map<string, PortableProfile>();
	for (const row of rows) {
		let profile = result.get(row.slug);
		if (!profile) {
			profile = { slug: row.slug, name: row.name, description: row.description, items: { skill: [], subagent: [], mcp: [] } };
			result.set(row.slug, profile);
		}
		if (row.artifact_type && row.ref && PROFILE_ITEM_TYPES.includes(row.artifact_type)) profile.items[row.artifact_type].push(row.ref);
	}
	return [...result.values()];
}

function skillSettingsForSharedFiles(): PortableSkillSettings[] {
	const shared = walkRegularFiles(getSharedSkillsDir(), false);
	const slugs = new Set<string>();
	for (const path of shared.files.keys()) {
		const first = path.split('/')[0];
		if (first && first !== '.metadata.json' && shared.files.has(`${first}/SKILL.md`)) slugs.add(first);
	}
	return [...slugs].sort().map(slug => {
		const skill = skillCatalog.get(slug);
		return { slug, enabled: skill?.enabled ?? true, engines: skill?.engines ?? [] };
	});
}

export function writePortableSnapshot(repoDir: string, userId: string): PortableExportResult {
	const localSkills = walkRegularFiles(getSharedSkillsDir(), false);
	const localRules = walkRegularFiles(join(getUserHomeDir(), '.agents', 'rules'), false);
	return writePortableFiles(repoDir, {
		settings: settingsForUser(userId),
		profiles: profilesFromDatabase(),
		skillSettings: skillSettingsForSharedFiles(),
		skillFiles: localSkills.files,
		ruleFiles: localRules.files
	}, localSkills.skippedSensitive + localRules.skippedSensitive, localSkills.skippedSymlinks + localRules.skippedSymlinks);
}

export function writePortableFiles(
	repoDir: string,
	snapshot: Omit<PortableSnapshot, 'skippedSensitive' | 'rulesIncluded' | 'ruleFiles'> & { ruleFiles?: Map<string, Buffer> },
	skippedSensitive = 0,
	skippedSymlinks = 0
): PortableExportResult {
	mkdirSync(repoDir, { recursive: true });
	writeJson(join(repoDir, MANIFEST_FILE), { format: FORMAT, version: VERSION } satisfies PortableManifest);
	writeJson(join(repoDir, SETTINGS_FILE), sanitizePortableSettings(snapshot.settings));

	const profilesDir = join(repoDir, PROFILES_DIR);
	rmSync(profilesDir, { recursive: true, force: true });
	mkdirSync(profilesDir, { recursive: true });
	const seenProfiles = new Set<string>();
	for (const profile of snapshot.profiles) {
		if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(profile.slug)) throw new Error(`Profile slug is unsafe for Git Sync: ${profile.slug}`);
		if (seenProfiles.has(profile.slug)) throw new Error(`Duplicate profile slug: ${profile.slug}`);
		seenProfiles.add(profile.slug);
		writeJson(join(profilesDir, `${profile.slug}.json`), profile);
	}

	writeJson(join(repoDir, SKILL_SETTINGS_FILE), snapshot.skillSettings);
	const skillsDir = join(repoDir, SKILLS_DIR);
	replaceScopeFiles(skillsDir, withoutRootGitignore(snapshot.skillFiles), existsSync(join(skillsDir, '.git')));
	const rulesDir = join(repoDir, RULES_DIR);
	replaceScopeFiles(rulesDir, snapshot.ruleFiles ?? new Map());
	const gitignorePath = join(repoDir, '.gitignore');
	const protectedPatterns = ['.env', '.env.*', '**/.env', '**/.env.*', '*.key', '*.pem', '*.p12', '*.pfx', '*.p8', '*.der', '*.jks', '**/credentials*', '**/secrets*'];
	writeSafeText(gitignorePath, protectedPatterns.join('\n') + '\n');

	return {
		filesWritten: snapshot.skillFiles.size + (snapshot.ruleFiles?.size ?? 0) + snapshot.profiles.length + 3,
		skippedSensitive,
		skippedSymlinks
	};
}

function withoutRootGitignore(files: Map<string, Buffer>): Map<string, Buffer> {
	if (!files.has('.gitignore')) return files;
	const result = new Map(files);
	result.delete('.gitignore');
	return result;
}

function replaceScopeFiles(directory: string, files: Map<string, Buffer>, preserveGit = false): void {
	mkdirSync(directory, { recursive: true });
	for (const entry of readdirSync(directory, { withFileTypes: true })) {
		if (preserveGit && (entry.name === '.git' || entry.name === '.gitignore')) continue;
		rmSync(join(directory, entry.name), { recursive: true, force: true });
	}
	for (const [relativePath, content] of files) {
		assertSafeRelativePath(relativePath);
		const destination = ensureSkillDirectories(directory, relativePath);
		writeFileSync(destination, content, { mode: 0o600 });
	}
}

function validateProfile(value: unknown, fileName: string): PortableProfile {
	if (!isRecord(value)) throw new Error(`Invalid profile data in ${fileName}.`);
	const slug = boundedString(value.slug, 200);
	const name = boundedString(value.name, 500);
	const description = boundedString(value.description, 4000);
	if (!slug || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) || fileName !== `${slug}.json` || name === null || !name.trim() || description === null) {
		throw new Error(`Invalid profile metadata in ${fileName}.`);
	}
	if (!isRecord(value.items)) throw new Error(`Invalid profile items in ${fileName}.`);
	const items = { skill: [], subagent: [], mcp: [] } as Record<ProfileItemType, string[]>;
	for (const type of PROFILE_ITEM_TYPES) {
		const refs = stringArray(value.items[type]);
		if (!refs) throw new Error(`Invalid ${type} references in ${fileName}.`);
		items[type] = refs;
	}
	return { slug, name, description, items };
}

function readJson(path: string): unknown {
	const stat = lstatSync(path);
	if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_JSON_BYTES) throw new Error(`Invalid or oversized Git Sync file: ${basename(path)}`);
	try {
		return JSON.parse(readFileSync(path, 'utf8')) as unknown;
	} catch {
		throw new Error(`Could not parse Git Sync file: ${basename(path)}`);
	}
}

function skillSettingsFromRepo(repoDir: string): PortableSkillSettings[] {
	const path = join(repoDir, SKILL_SETTINGS_FILE);
	if (!existsSync(path)) return [];
	const value = readJson(path);
	if (!Array.isArray(value) || value.length > MAX_SKILL_FILES) throw new Error('Invalid skill settings file.');
	const result: PortableSkillSettings[] = [];
	const seen = new Set<string>();
	const allowedEngines = new Set<string>(ARTIFACT_ENGINES);
	for (const item of value) {
		if (!isRecord(item) || typeof item.slug !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(item.slug) || typeof item.enabled !== 'boolean') {
			throw new Error('Invalid skill settings entry.');
		}
		const engines = stringArray(item.engines, 100);
		if (!engines || engines.some(engine => !allowedEngines.has(engine)) || seen.has(item.slug)) throw new Error(`Invalid skill settings for ${item.slug}.`);
		seen.add(item.slug);
		result.push({ slug: item.slug, enabled: item.enabled, engines });
	}
	return result;
}

export function readPortableSnapshot(repoDir: string): PortableSnapshot {
	const manifest = readJson(join(repoDir, MANIFEST_FILE));
	if (!isRecord(manifest) || manifest.format !== FORMAT || (manifest.version !== 1 && manifest.version !== 2 && manifest.version !== VERSION)) {
		throw new Error('Unsupported Clopen Git Sync format.');
	}

	const settings = sanitizePortableSettings(readJson(join(repoDir, SETTINGS_FILE)));
	const profilesDir = join(repoDir, PROFILES_DIR);
	const profiles: PortableProfile[] = [];
	const seenProfiles = new Set<string>();
	if (existsSync(profilesDir)) {
		const stat = lstatSync(profilesDir);
		if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Git Sync profiles path must be a directory.');
		for (const entry of readdirSync(profilesDir, { withFileTypes: true })) {
			if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
			const profile = validateProfile(readJson(join(profilesDir, entry.name)), entry.name);
			if (seenProfiles.has(profile.slug)) throw new Error(`Duplicate profile slug: ${profile.slug}`);
			seenProfiles.add(profile.slug);
			profiles.push(profile);
		}
	}

	const skillDir = join(repoDir, SKILLS_DIR);
	const skillScan = walkRegularFiles(skillDir, true);
	const rulesIncluded = manifest.version === VERSION;
	const ruleFiles = rulesIncluded ? walkRegularFiles(join(repoDir, RULES_DIR), true).files : new Map<string, Buffer>();
	return {
		settings,
		profiles,
		skillSettings: skillSettingsFromRepo(repoDir),
		skillFiles: skillScan.files,
		ruleFiles,
		rulesIncluded,
		skippedSensitive: skillScan.skippedSensitive
	};
}

/** Keep the nested skills scope repo in sync with the shared skills directory. */
export function writeSkillsScopeSnapshot(repoDir: string): PortableExportResult {
	const scan = walkRegularFiles(getSharedSkillsDir(), false);
	const localSkills = withoutRootGitignore(scan.files);
	replaceScopeFiles(repoDir, localSkills, true);
	const gitignorePath = join(repoDir, '.gitignore');
	if (!existsSync(gitignorePath)) {
		const protectedPatterns = ['.env', '.env.*', '**/.env', '**/.env.*', '*.key', '*.pem', '*.p12', '*.pfx', '*.p8', '*.der', '*.jks', '**/credentials*', '**/secrets*'];
		writeSafeText(gitignorePath, protectedPatterns.join('\n') + '\n');
	}
	return { filesWritten: localSkills.size + 1, skippedSensitive: scan.skippedSensitive, skippedSymlinks: scan.skippedSymlinks };
}

export function readSkillsScopeSnapshot(repoDir: string): { skillFiles: Map<string, Buffer>; skippedSensitive: number } {
	const scan = walkRegularFiles(repoDir, true);
	const skillFiles = withoutRootGitignore(scan.files);
	if ([...skillFiles.keys()].some(path => !path.includes('/') && path !== '.metadata.json')) {
		throw new Error('Skills scope files must live inside a skill folder.');
	}
	return { skillFiles, skippedSensitive: scan.skippedSensitive };
}

export function applySkillsScopeSnapshot(repoDir: string): { backupDir: string; skippedSensitive: number } {
	const snapshot = withoutRootGitignore(walkRegularFiles(repoDir, true).files);
	const backupDir = join(getGitSyncDataDir(), 'git-sync-backups', `before-skills-pull-${Date.now()}-${randomUUID().slice(0, 8)}`);
	replaceScopeFiles(backupDir, currentSkillFiles());
	const beforeSkills = currentSkillFiles();
	try {
		syncSkillFiles(snapshot);
		return { backupDir, skippedSensitive: 0 };
	} catch (error) {
		syncSkillFiles(beforeSkills);
		throw error;
	}
}

function currentSkillFiles(): Map<string, Buffer> {
	return walkRegularFiles(getSharedSkillsDir(), false).files;
}

export function readPortableRuleFiles(root = join(getUserHomeDir(), '.agents', 'rules')): Map<string, Buffer> {
	return walkRegularFiles(root, false).files;
}

export function syncPortableRuleFiles(files: Map<string, Buffer>, root = join(getUserHomeDir(), '.agents', 'rules')): void {
	if (existsSync(root)) {
		const rootStat = lstatSync(root);
		if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) throw new Error('The shared rules path is not a regular directory.');
	} else if (files.size > 0) {
		mkdirSync(root, { recursive: true });
	}
	const current = readPortableRuleFiles(root);
	for (const path of current.keys()) {
		if (!files.has(path)) rmSync(join(root, ...path.split('/')), { force: true });
	}
	for (const [path, content] of files) {
		const destination = ensureSkillDirectories(root, path);
		if (existsSync(destination) && lstatSync(destination).isSymbolicLink()) throw new Error(`Unsafe linked file in shared rules: ${path}`);
		writeFileSync(destination, content, { mode: 0o600 });
	}
}

function syncSkillFiles(files: Map<string, Buffer>): void {
	const root = getSharedSkillsDir();
	if (existsSync(root) && lstatSync(root).isSymbolicLink()) throw new Error('Shared skills path is a symlink; Git Sync will not write through it.');
	const current = walkRegularFiles(root, false).files;
	for (const path of current.keys()) {
		if (files.has(path)) continue;
		rmSync(join(root, ...path.split('/')), { force: true });
	}
	for (const [path, content] of files) {
		const destination = ensureSkillDirectories(root, path);
		if (existsSync(destination) && lstatSync(destination).isSymbolicLink()) rmSync(destination, { force: true });
		writeFileSync(destination, content, { mode: 0o600 });
	}
}

export function replaceProfilesInDatabase(db: DatabaseConnection, profiles: PortableProfile[]): void {
	const existing = db.prepare('SELECT id, slug FROM profiles ORDER BY id').all() as { id: number; slug: string }[];
	const oldSlugById = new Map(existing.map(profile => [profile.id, profile.slug]));
	const projectRefs = db.prepare('SELECT id, default_profile_id FROM projects WHERE default_profile_id IS NOT NULL').all() as { id: string; default_profile_id: number }[];
	const sessionRefs = db.prepare('SELECT id, profile_id FROM chat_sessions WHERE profile_id IS NOT NULL').all() as { id: string; profile_id: number }[];
	const desiredSlugs = new Set(profiles.map(profile => profile.slug));
	const idsBySlug = new Map(existing.map(profile => [profile.slug, profile.id]));

	for (const row of existing) {
		if (!desiredSlugs.has(row.slug)) {
			db.prepare("DELETE FROM permission_sets WHERE scope = 'profile' AND profile_id = ?").run(row.id);
			db.prepare('DELETE FROM profile_items WHERE profile_id = ?').run(row.id);
			db.prepare('DELETE FROM profiles WHERE id = ?').run(row.id);
		}
	}
	for (const profile of profiles) {
		let id = idsBySlug.get(profile.slug);
		if (id === undefined) {
			const inserted = db.prepare('INSERT INTO profiles (slug, name, description) VALUES (?, ?, ?)').run(profile.slug, profile.name, profile.description) as { lastInsertRowid: number | bigint };
			id = Number(inserted.lastInsertRowid);
			idsBySlug.set(profile.slug, id);
		} else {
			db.prepare('UPDATE profiles SET name = ?, description = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(profile.name, profile.description, id);
		}
		db.prepare('DELETE FROM profile_items WHERE profile_id = ?').run(id);
		const insertItem = db.prepare('INSERT OR IGNORE INTO profile_items (profile_id, artifact_type, ref) VALUES (?, ?, ?)');
		for (const type of PROFILE_ITEM_TYPES) for (const ref of profile.items[type]) insertItem.run(id, type, ref);
	}

	for (const row of projectRefs) {
		const oldSlug = oldSlugById.get(row.default_profile_id);
		db.prepare('UPDATE projects SET default_profile_id = ? WHERE id = ?').run(oldSlug ? (idsBySlug.get(oldSlug) ?? null) : null, row.id);
	}
	for (const row of sessionRefs) {
		const oldSlug = oldSlugById.get(row.profile_id);
		db.prepare('UPDATE chat_sessions SET profile_id = ? WHERE id = ?').run(oldSlug ? (idsBySlug.get(oldSlug) ?? null) : null, row.id);
	}
}

function persistPortableSettings(userId: string, settings: Partial<AppSettings>): void {
	settingsQueries.set(`user:${userId}:settings`, JSON.stringify(settings));
}

export function applyPortableSnapshot(repoDir: string, userId: string): { backupDir: string; skippedSensitive: number } {
	const snapshot = readPortableSnapshot(repoDir);
	const rulesRoot = join(getUserHomeDir(), '.agents', 'rules');
	if (snapshot.rulesIncluded && existsSync(rulesRoot)) {
		const rulesStat = lstatSync(rulesRoot);
		if (rulesStat.isSymbolicLink() || !rulesStat.isDirectory()) throw new Error('The shared rules path is not a regular directory.');
	}
	const backupRoot = join(dirname(repoDir), 'git-sync-backups');
	mkdirSync(backupRoot, { recursive: true });
	const backupDir = join(backupRoot, `before-pull-${Date.now()}-${randomUUID().slice(0, 8)}`);
	const previousSettings = settingsForUser(userId);
	const previousProfiles = profilesFromDatabase();
	const previousSkills = currentSkillFiles();
	const previousRules = readPortableRuleFiles();
	writePortableFiles(backupDir, {
		settings: previousSettings,
		profiles: previousProfiles,
		skillSettings: skillSettingsForSharedFiles(),
		skillFiles: previousSkills,
		ruleFiles: previousRules
	});

	const beforeSkills = currentSkillFiles();
	const skillSlugs = new Set([...snapshot.skillFiles.keys()].filter(path => path.endsWith('/SKILL.md')).map(path => path.split('/')[0]).filter(Boolean));
	const previousSkillSlugs = new Set([...beforeSkills.keys()].filter(path => path.endsWith('/SKILL.md')).map(path => path.split('/')[0]));
	try {
		const db = getDatabase();
		const applyChanges = () => {
			persistPortableSettings(userId, snapshot.settings);
			replaceProfilesInDatabase(db, snapshot.profiles);
			syncSkillFiles(snapshot.skillFiles);
			if (snapshot.rulesIncluded) syncPortableRuleFiles(snapshot.ruleFiles);
			skillCatalog.invalidate();
			for (const slug of previousSkillSlugs) {
				if (!skillSlugs.has(slug) && !skillCatalog.get(slug)) skillSettingsQueries.remove(slug);
			}
			for (const skill of snapshot.skillSettings.filter(item => skillSlugs.has(item.slug))) {
				skillService.configure(skill.slug, { enabled: skill.enabled, engines: skill.engines as ArtifactEngine[] });
			}
		};
		const applyDb = db.transaction?.(applyChanges);
		if (applyDb) applyDb();
		else applyChanges();
		skillCatalog.invalidate();
		return { backupDir, skippedSensitive: snapshot.skippedSensitive };
	} catch (error) {
		try {
			syncSkillFiles(beforeSkills);
			if (snapshot.rulesIncluded) syncPortableRuleFiles(previousRules);
			skillCatalog.invalidate();
		} catch {
			throw new Error('Git Sync import failed and shared files could not be restored. Local backup was kept.');
		}
		throw error;
	}
}
