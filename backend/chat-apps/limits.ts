/**
 * What a chat app lets a bot move, set by the platform rather than by Clopen.
 * The web app has no file size limit; a bot does. These are Telegram's Bot
 * API ceilings, the strictest of the platforms Clopen supports.
 */

/** Largest file a bot can send into a chat (`sendDocument`). */
export const MAX_OUTBOUND_FILE_BYTES = 50 * 1024 * 1024;

/** Largest picture a bot can send as a photo (`sendPhoto`). */
export const MAX_OUTBOUND_PHOTO_BYTES = 10 * 1024 * 1024;
