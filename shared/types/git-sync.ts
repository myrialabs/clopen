export const GIT_SYNC_SCOPES = ['root', 'skills'] as const;
export type GitSyncScope = (typeof GIT_SYNC_SCOPES)[number];
