export interface FlutterReleaseCandidate {
	version: string;
	channel: string;
}

interface ParsedVersion {
	major: number;
	minor: number;
	patch: number;
	preRelease: string | null;
}

function parseVersion(value: string): ParsedVersion | null {
	const match = value.trim().match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/);
	if (!match) return null;
	return {
		major: Number(match[1]),
		minor: Number(match[2]),
		patch: Number(match[3]),
		preRelease: match[4] ?? null
	};
}

function compareVersions(left: ParsedVersion, right: ParsedVersion): number {
	for (const key of ['major', 'minor', 'patch'] as const) {
		if (left[key] !== right[key]) return left[key] - right[key];
	}
	if (left.preRelease === right.preRelease) return 0;
	if (left.preRelease === null) return 1;
	if (right.preRelease === null) return -1;
	return left.preRelease.localeCompare(right.preRelease, undefined, { numeric: true });
}

function parseAlternative(value: string): Array<(version: ParsedVersion) => boolean> | null {
	const normalized = value.trim();
	if (normalized === 'any' || normalized === '*') return [];
	if (!normalized) return null;
	const comparators: Array<(version: ParsedVersion) => boolean> = [];
	const tokenPattern = /(>=|<=|>|<|=|\^|~|~>)?\s*(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)/g;
	let consumed = '';
	for (const match of normalized.matchAll(tokenPattern)) {
		consumed += match[0];
		const operator = match[1] ?? '=';
		const target = parseVersion(match[2]);
		if (!target) return null;
		const compare = (version: ParsedVersion) => compareVersions(version, target);
		if (operator === '^' || operator === '~' || operator === '~>') {
			let upper: ParsedVersion;
			if (operator === '^') {
				upper = target.major > 0
					? { major: target.major + 1, minor: 0, patch: 0, preRelease: null }
					: target.minor > 0
						? { major: 0, minor: target.minor + 1, patch: 0, preRelease: null }
						: { major: 0, minor: 0, patch: target.patch + 1, preRelease: null };
			} else {
				upper = { major: target.major, minor: target.minor + 1, patch: 0, preRelease: null };
			}
			comparators.push((version) => compare(version) >= 0 && compareVersions(version, upper) < 0);
		} else if (operator === '>=') comparators.push((version) => compare(version) >= 0);
		else if (operator === '>') comparators.push((version) => compare(version) > 0);
		else if (operator === '<=') comparators.push((version) => compare(version) <= 0);
		else if (operator === '<') comparators.push((version) => compare(version) < 0);
		else comparators.push((version) => compare(version) === 0);
	}
	if (comparators.length === 0 || normalized.replace(/[\s,]+/g, '') !== consumed.replace(/[\s,]+/g, '')) return null;
	return comparators;
}

export function matchesFlutterVersionConstraint(version: string, constraint: string): boolean | null {
	const candidate = parseVersion(version);
	if (!candidate) return null;
	const normalized = constraint.trim();
	if (normalized === 'any' || normalized === '*') return true;
	if (!normalized) return null;
	const alternatives = normalized.split('||').map(parseAlternative);
	if (alternatives.some((alternative) => alternative === null)) return null;
	return (alternatives as Array<Array<(version: ParsedVersion) => boolean>>).some((comparators) =>
		comparators.every((matches) => matches(candidate))
	);
}

export function recommendFlutterVersions<T extends FlutterReleaseCandidate>(
	releases: readonly T[],
	constraint: string | null,
	limit = 3
): T[] {
	if (limit < 1) return [];
	const stable = releases.filter((release) => release.channel === 'stable' && parseVersion(release.version));
	const matchingStable = constraint
		? stable.filter((release) => matchesFlutterVersionConstraint(release.version, constraint) === true)
		: stable;
	const matching = matchingStable.length > 0 || !constraint
		? matchingStable
		: releases.filter((release) => parseVersion(release.version) && matchesFlutterVersionConstraint(release.version, constraint) === true);
	return [...matching]
		.sort((left, right) => {
			const a = parseVersion(left.version);
			const b = parseVersion(right.version);
			if (!a || !b) return 0;
			return compareVersions(b, a);
		})
		.slice(0, limit);
}
