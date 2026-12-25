export const INITIAL_INDEX_DELAY_MS = 750;
export const INITIAL_SESSION_SYNC_QUEUE_START_DELAY_MS = 5_500;
export const INITIAL_PROVIDER_RESTORE_DELAY_MS = 8_000;
export const AUTO_INDEX_REFRESH_INTERVAL_MS = 10 * 60 * 1000;
/** How often an idle search backend looks for session index storage that can still be compacted. */
export const STORAGE_COMPACTION_IDLE_INTERVAL_MS = 30 * 1000;
export const INITIAL_SKILL_USAGE_REFRESH_DELAY_MS = 16_000;
export const INITIAL_APP_UPDATE_CHECK_DELAY_MS = 24_000;
export const AUTO_SKILL_USAGE_REFRESH_INTERVAL_MS = 10 * 60 * 1000;
export const AUTO_SESSION_SYNC_QUEUE_INTERVAL_MS = 5 * 1000;
export const STALE_SESSION_SYNC_EVENT_AGE_MS = 5 * 60 * 1000;
export const LIVE_SESSION_REFRESH_INTERVAL_MS = 30 * 1000;
export const LIVE_SESSION_SNAPSHOT_CACHE_TTL_MS = 5 * 1000;
export const LIVE_SESSION_INACTIVITY_TIMEOUT_MS = 24 * 60 * 60 * 1000;
// The Claude statusline bridge rewrites ~/.claude/statusline-snapshot.json whenever Claude Code
// renders its statusline, so poll often enough that the quota panel tracks it while the window
// stays open instead of freezing on the value captured at mount.
export const QUOTA_REFRESH_INTERVAL_MS = 60 * 1000;
