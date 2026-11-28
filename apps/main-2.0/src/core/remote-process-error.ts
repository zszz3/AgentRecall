import { COLLECTION_MAX_BUFFER_MIB, COLLECTION_TIMEOUT_SECONDS } from "./environment-collection-limits";

/** Formats remote process failures without exposing collected session payloads. */
export function formatRemoteSyncProcessError(
  error: unknown,
  stdout: string,
  stderr: string,
  options = { timeout: COLLECTION_TIMEOUT_SECONDS.default * 1000, maxBuffer: COLLECTION_MAX_BUFFER_MIB.default * 1024 * 1024 },
  transport = "SSH",
): string {
  const processError = error as { code?: string | number | null; killed?: boolean; message?: string };
  const reason = processError.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"
    ? `${transport} remote sync output exceeded ${options.maxBuffer / (1024 * 1024)} MiB.`
    : processError.killed
      ? `${transport} remote sync timed out after ${options.timeout / 1000}s.`
      : `${transport} remote sync failed${processError.code ? ` with exit code ${processError.code}` : ""}.`;
  // A child-process error's message may itself contain the command and output.
  // Never append it when a session payload was returned on either stream.
  if (looksLikeRemotePayload(stdout) || looksLikeRemotePayload(stderr)) {
    const bytes = Buffer.byteLength(stdout) + Buffer.byteLength(stderr);
    return `${reason} The remote produced ${formatBytes(bytes)} of session data before failing; the payload output is hidden to avoid flooding the app.`;
  }
  const detail = stderr.trim() || stdout.trim();
  return `${reason} ${truncateRemoteError(detail || processError.message || "No error details were returned.")}`;
}

function looksLikeRemotePayload(output: string): boolean {
  return /(?:^|\n)\s*\{\s*"kind"\s*:\s*"(?:codex-session|codex-guardian-review|codex-index|claude-project|claude-session-index|codebuddy-project|codewiz-session|opencode-session|qoder-project|omp-session)"/.test(output);
}

function truncateRemoteError(value: string, maxChars = 1200): string {
  if (value.length <= maxChars) return value;
  return `${value.slice(0, maxChars)}... truncated ${formatBytes(Buffer.byteLength(value))}`;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} bytes`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}
