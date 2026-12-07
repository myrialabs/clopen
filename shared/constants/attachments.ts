/**
 * Attachment constants shared by the web composer, the chat apps and the stream.
 *
 * Any file can be attached, of any size the disk can take (see
 * backend/files/disk-space.ts). What goes to the model inline (when the model
 * takes the kind and the engine carries it, up to the inline limit — see
 * `shared/utils/attachment-delivery.ts`) is sent as-is; everything else is
 * saved into the chat's own folder and named in the prompt — see
 * `backend/chat/attachments.ts` and `backend/chat/attachment-store.ts`.
 */

/** Largest file sent to the model inline; a bigger one is saved instead. */
export const MAX_INLINE_ATTACHMENT_BYTES = 10 * 1024 * 1024;

/** Media type of an attached folder. */
export const FOLDER_MEDIA_TYPE = 'inode/directory';
