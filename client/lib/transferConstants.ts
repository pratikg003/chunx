// Shared by the 1:1 sender (fileSender.ts) and the mesh uploader (swarm/uploader.ts).

/** Payload bytes per chunk. Each frame adds a 22-byte header. */
export const CHUNK_SIZE = 64 * 1024

/** Stop queueing frames on a DataChannel once its bufferedAmount exceeds this. */
export const BUFFER_PAUSE_THRESHOLD = 1024 * 1024

/** Resume on `bufferedamountlow`, which fires when bufferedAmount drops below this. */
export const BUFFER_RESUME_THRESHOLD = 256 * 1024
