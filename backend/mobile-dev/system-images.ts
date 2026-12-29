const SYSTEM_IMAGE_REPOSITORY_URL = 'https://dl.google.com/android/repository/sys-img/google_apis/sys-img2-3.xml';
const SYSTEM_IMAGE_METADATA_TTL_MS = 6 * 60 * 60 * 1000;
let repositoryMetadataCache: { xml: string; expiresAt: number } | null = null;

export type AndroidSystemImageAbi = 'arm64-v8a' | 'x86_64';

export function getAndroidSystemImageAbi(): AndroidSystemImageAbi {
	if (process.arch === 'arm64') return 'arm64-v8a';
	if (process.arch === 'x64') return 'x86_64';
	throw new Error(`Android system images are not available for ${process.platform}/${process.arch}.`);
}

export function parseAndroidSystemImagePackage(
	xml: string,
	apiLevel: number,
	abi: AndroidSystemImageAbi
): { packagePath: string; downloadSizeBytes: number } | null {
	const basePath = `system-images;android-${apiLevel}`;
	const packagePathPattern = new RegExp(`^${basePath}(?:[.-][^;]+)?;google_apis;${abi}$`);
	const candidates: Array<{ packagePath: string; downloadSizeBytes: number; extensionLevel: number; apiRevision: number }> = [];
	const packageRegex = /<remotePackage\b([^>]*)>([\s\S]*?)<\/remotePackage>/g;

	for (const match of xml.matchAll(packageRegex)) {
		const packagePath = match[1].match(/\bpath="([^"]+)"/)?.[1];
		if (!packagePath || !packagePathPattern.test(packagePath)) continue;

		const details = match[2];
		const apiRevision = Number.parseFloat(details.match(/<api-level>\s*([^<]+)\s*<\/api-level>/)?.[1] ?? String(apiLevel));
		const extensionLevel = Number(details.match(/<extension-level>\s*(\d+)\s*<\/extension-level>/)?.[1] ?? 0);
		const archive = details.match(/<complete\b[^>]*>([\s\S]*?)<\/complete>/)?.[1];
		const size = Number(archive?.match(/<size>\s*(\d+)\s*<\/size>/)?.[1]);
		if (!Number.isFinite(apiRevision) || !Number.isSafeInteger(size) || size <= 0) continue;
		candidates.push({ packagePath, downloadSizeBytes: size, extensionLevel, apiRevision });
	}

	candidates.sort((left, right) => right.extensionLevel - left.extensionLevel || right.apiRevision - left.apiRevision);
	const latest = candidates[0];
	return latest ? { packagePath: latest.packagePath, downloadSizeBytes: latest.downloadSizeBytes } : null;
}

async function getRepositoryMetadata(): Promise<string> {
	if (repositoryMetadataCache && repositoryMetadataCache.expiresAt > Date.now()) return repositoryMetadataCache.xml;
	const response = await fetch(SYSTEM_IMAGE_REPOSITORY_URL, { signal: AbortSignal.timeout(15_000) });
	if (!response.ok) throw new Error('Could not read Android system image download sizes.');
	const xml = await response.text();
	repositoryMetadataCache = { xml, expiresAt: Date.now() + SYSTEM_IMAGE_METADATA_TTL_MS };
	return xml;
}

export async function getAndroidSystemImagePackage(apiLevel: number): Promise<{
	abi: AndroidSystemImageAbi;
	packagePath: string;
	downloadSizeBytes: number;
}> {
	const abi = getAndroidSystemImageAbi();
	const xml = await getRepositoryMetadata();
	const image = parseAndroidSystemImagePackage(xml, apiLevel, abi);
	if (!image) throw new Error(`Download size is unavailable for Android API ${apiLevel} on ${abi}.`);
	return { abi, ...image };
}
