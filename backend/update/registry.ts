/**
 * The latest published Clopen, as the npm registry describes it.
 *
 * The registry's `latest` document is the published package.json, so besides
 * the version it carries what a restart needs to know before installing:
 * the Bun range (`engines.bun`) and the launcher fingerprint stamped at
 * publish time (scripts/stamp-launcher-fingerprint.ts).
 */

export interface PackageManifest {
	version: string;
	engines?: { bun?: string };
	clopenLauncherFingerprint?: string;
}

const LATEST_URL = 'https://registry.npmjs.org/@myrialabs/clopen/latest';

export async function fetchLatestManifest(): Promise<PackageManifest> {
	const response = await fetch(LATEST_URL);
	if (!response.ok) {
		throw new Error(`npm registry returned ${response.status}`);
	}
	return await response.json() as PackageManifest;
}
