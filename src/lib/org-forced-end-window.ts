/**
 * In-flight uploads after an org-forced end. One window, named once.
 * Client-safe: staff copy derives the minute count from this value.
 * 15 minutes. See docs/BACKLOG.md.
 */
export const ORG_FORCED_END_UPLOAD_WINDOW_MS = 15 * 60 * 1000;
