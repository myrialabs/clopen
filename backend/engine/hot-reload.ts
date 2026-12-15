/**
 * Applying engine config changes without anyone pressing anything.
 *
 * This is the piece that replaced the "Restart Server" button. The button asked
 * the user to understand something they should never have had to: that an engine
 * froze its configuration when it started, and that their edit would quietly do
 * nothing until they told it to start again.
 *
 * Open Code 2 runs in process and re-reads its config file the moment it
 * changes, so applying a change is rewriting that file (see
 * adapters/opencode/host.ts) — now, so the model list the client refetches on
 * `engine:config-changed` already shows a provider that was just added. A turn
 * in flight keeps running: Open Code reloads its config around executions, it
 * does not stop them.
 *
 * Other engines hold no baked config but do cache credentialed clients, which
 * retiring evicts without touching a stream that is mid-answer.
 */

import { onEngineConfigChanged } from './config-revision';
import { retireAllEngines } from './index';
import { currentHost, syncHostConfig } from './adapters/opencode/host';
import { debug } from '$shared/utils/logger';

let started = false;

/** Start reacting to engine config changes. Idempotent. */
export function startEngineHotReload(): void {
	if (started) return;
	started = true;

	onEngineConfigChanged(revision => {
		retireAllEngines();
		// Not started yet: it reads the current config when it starts.
		if (!currentHost()) return;
		void syncHostConfig()
			.then(() => debug.log('engine', `Open Code config brought to revision ${revision}`))
			.catch(error => {
				// Deliberately silent to the user: the honest place to report a
				// config that cannot apply is the turn that needs it, which retries it.
				debug.warn('engine', 'Open Code config refresh failed; the next turn will retry it', error);
			});
	});

	debug.log('engine', 'Engine hot-reload active');
}
