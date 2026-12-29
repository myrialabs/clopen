import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { MobileFlutterProjectScan } from '$shared/types/mobile-dev';

const MAX_PUBSPEC_BYTES = 256 * 1024;
const MAX_MAKEFILE_BYTES = 256 * 1024;
const MAX_MAKEFILE_TARGETS = 500;
const MAKEFILE_NAMES = ['GNUmakefile', 'makefile', 'Makefile'] as const;
const MAKEFILE_TARGET_LINE = /^([A-Za-z0-9_./@+-]+(?:[ \t]+[A-Za-z0-9_./@+-]+)*)[ \t]*(::|:)(.*)$/;
const MAKEFILE_ASSIGNMENT = /^\s*(?:=|\?=|\+=|!=)/;

function parseScalar(value: string): string | null {
	const withoutComment = value.replace(/\s+#.*$/, '').trim();
	if (!withoutComment) return null;
	const quoted = withoutComment.match(/^(?:"([^"]*)"|'([^']*)')$/);
	return quoted ? quoted[1] ?? quoted[2] ?? null : withoutComment;
}

function readEnvironmentConstraint(source: string, key: 'flutter' | 'sdk'): string | null {
	let inEnvironment = false;
	for (const line of source.split(/\r?\n/)) {
		if (!inEnvironment) {
			if (/^environment:\s*(?:#.*)?$/.test(line)) inEnvironment = true;
			continue;
		}
		if (line && !/^\s/.test(line)) break;
		const match = line.match(new RegExp(`^ {2}${key}:\\s*(.*?)\\s*$`));
		if (match) return parseScalar(match[1]);
	}
	return null;
}

function hasFlutterSdkDependency(source: string): boolean {
	let section = '';
	let inFlutterDependency = false;
	for (const line of source.split(/\r?\n/)) {
		const topLevel = line.match(/^([A-Za-z_][\w-]*):\s*(?:#.*)?$/);
		if (topLevel) {
			section = topLevel[1];
			inFlutterDependency = false;
			continue;
		}
		if (section !== 'dependencies' && section !== 'dev_dependencies') continue;
		if (/^ {2}flutter:\s*(?:#.*)?$/.test(line)) {
			inFlutterDependency = true;
			continue;
		}
		if (inFlutterDependency && /^ {2}\S/.test(line)) inFlutterDependency = false;
		if (inFlutterDependency && /^ {4}sdk:\s*flutter\s*(?:#.*)?$/.test(line)) return true;
	}
	return false;
}

export function parseFlutterPubspec(source: string): Pick<MobileFlutterProjectScan, 'isFlutterProject' | 'flutterConstraint' | 'dartConstraint'> {
	const isFlutterProject = /^flutter:\s*(?:#.*)?$/m.test(source) || hasFlutterSdkDependency(source);
	return {
		isFlutterProject,
		flutterConstraint: readEnvironmentConstraint(source, 'flutter'),
		dartConstraint: readEnvironmentConstraint(source, 'sdk')
	};
}

export function parseMakefileTargets(source: string): string[] {
	const targets = new Set<string>();
	for (const line of source.split(/\r?\n/)) {
		if (!line || /^[\t ]/.test(line) || /^\s*#/.test(line)) continue;
		const match = line.match(MAKEFILE_TARGET_LINE);
		if (!match || MAKEFILE_ASSIGNMENT.test(match[3])) continue;
		for (const target of match[1].split(/[ \t]+/)) {
			if (target.startsWith('.') || target.includes('%')) continue;
			targets.add(target);
			if (targets.size >= MAX_MAKEFILE_TARGETS) return [...targets];
		}
	}
	return [...targets];
}

export async function readMakefileTargets(root: string): Promise<string[]> {
	for (const name of MAKEFILE_NAMES) {
		const makefilePath = join(root, name);
		try {
			const info = await stat(makefilePath);
			if (!info.isFile() || info.size > MAX_MAKEFILE_BYTES) return [];
			return parseMakefileTargets(await readFile(makefilePath, 'utf8'));
		} catch (error) {
			if (error instanceof Error && 'code' in error && error.code === 'ENOENT') continue;
			throw error;
		}
	}
	return [];
}

export async function scanFlutterProject(
	projectId: string | null,
	projectName: string,
	root: string
): Promise<MobileFlutterProjectScan> {
	const pubspecPath = join(root, 'pubspec.yaml');
	const makeTargets = await readMakefileTargets(root);
	let source: string;
	try {
		const info = await stat(pubspecPath);
		if (!info.isFile()) throw new Error('pubspec.yaml is not a file.');
		if (info.size > MAX_PUBSPEC_BYTES) throw new Error('pubspec.yaml exceeds 256 KB.');
		source = await readFile(pubspecPath, 'utf8');
	} catch (error) {
		if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
			return { projectId, projectName, isFlutterProject: false, flutterConstraint: null, dartConstraint: null, makeTargets };
		}
		throw error;
	}
	return { projectId, projectName, ...parseFlutterPubspec(source), makeTargets };
}
