// Transfer sizes and limits, shared by the swarm code (MANIFEST checks,
// Uploader/PieceServer), swarm/channel.ts and peerConnection.ts.

/** Payload bytes per chunk. Each frame adds a 22-byte header. Every MANIFEST must use it. */
export const CHUNK_SIZE = 64 * 1024

/** Largest file a broadcast may carry (64 GiB, about a million chunks). */
export const MAX_FILE_SIZE = 64 * 1024 ** 3

/** Longest file name and MIME type a MANIFEST may carry, in UTF-16 code units. */
export const MAX_NAME_LENGTH = 1024
export const MAX_MIME_LENGTH = 255

/** A DataChannel string (JSON control message) longer than this is ignored unread. */
export const MAX_CONTROL_MESSAGE = 64 * 1024

/** Stop queueing frames on a DataChannel once its bufferedAmount exceeds this. */
export const BUFFER_PAUSE_THRESHOLD = 1024 * 1024

/** Resume on `bufferedamountlow`, which fires when bufferedAmount drops below this. */
export const BUFFER_RESUME_THRESHOLD = 256 * 1024
