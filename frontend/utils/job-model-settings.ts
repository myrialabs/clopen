import type { AppSettings, JobModelSettings } from '$shared/types/stores/settings';

type JobSettings = Pick<AppSettings, 'commitGenerator' | 'artifactGenerator'>;

/**
 * The background jobs' models as they were saved.
 *
 * A fresh install runs an unpicked job on the free model. Settings saved before
 * that was a choice ran it on the chat's model and keep doing so: the free model
 * is another provider, and an update must not start sending diffs there.
 */
export function restoreJobModels(defaults: JobSettings, saved: Partial<JobSettings>): JobSettings {
	const restore = <T extends JobModelSettings>(base: T, stored?: Partial<T>): T => ({
		...base,
		...stored,
		fallback: stored?.fallback ?? 'chat'
	});
	return {
		commitGenerator: restore(defaults.commitGenerator, saved.commitGenerator),
		artifactGenerator: defaults.artifactGenerator && restore(defaults.artifactGenerator, saved.artifactGenerator)
	};
}
