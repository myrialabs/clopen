/**
 * Grok Build session-store isolation.
 *
 * Grok Build local agents persist to disk. The SDK's default backend is on-disk
 * SQLite under `getDefaultSdkStateRoot()` (which needs the native `sqlite3`
 * addon), and it would write under the user's own state root. We sidestep both
 * concerns by pointing every agent at a portable `JsonlLocalAgentStore` rooted in
 * Clopen's ISOLATED engine dir (`{clopenDir}/engine/grok-build/user/agents/`), never
 * `~/.cursor` (README §10.19).
 *
 * The store is keyed per project so concurrent projects never collide, and a
 * resume/fork within a project reuses the same store instance directory.
 */

import { join } from 'node:path';
import type { JsonlLocalAgentStore } from '@cursor/sdk';
import { getEngineUserConfigDir } from '$backend/utils/paths';
import { loadEngineSdk } from '$backend/engine/sdk-loader';

/** Root dir holding every project's isolated Grok Build agent store. */
export function getGrokBuildStoreRoot(): string {
	return join(getEngineUserConfigDir('grok-build'), 'agents');
}

/** Per-project isolated store directory. */
export function getGrokBuildStoreDir(projectPath: string): string {
	return join(getGrokBuildStoreRoot(), projectPath.replace(/[^a-zA-Z0-9]/g, '-') || 'default');
}

/** A per-project `JsonlLocalAgentStore` for a stream (create + resume + fork). */
export async function getGrokBuildStore(projectPath: string): Promise<JsonlLocalAgentStore> {
	const { JsonlLocalAgentStore } = await loadEngineSdk<typeof import('@cursor/sdk')>('grok-build', '@cursor/sdk');
	return new JsonlLocalAgentStore(getGrokBuildStoreDir(projectPath));
}
