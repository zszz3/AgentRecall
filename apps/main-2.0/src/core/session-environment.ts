import type { EnvironmentKind, SessionEnvironment, SessionSource } from "./types";

export interface SessionEnvironmentIdentity {
  environmentKind: EnvironmentKind;
  environmentId: string;
  sourceAvailable?: boolean;
  source?: SessionSource;
  filePath?: string | null;
}

export interface SessionStorageIdentity {
  environmentId: string;
  storageEnvironmentId?: string;
}

export function isLocalSessionEnvironment(session: SessionEnvironmentIdentity): boolean {
  return session.environmentKind === "local" && session.environmentId === "local";
}

export function isLocalSessionStorage(session: SessionStorageIdentity): boolean {
  return (session.storageEnvironmentId ?? session.environmentId) === "local";
}

export function isReadOnlySessionSource(
  session: Pick<SessionEnvironmentIdentity, "source" | "filePath">,
): boolean {
  return isCodexSqliteSession(session)
    || session.source === "workbuddy-cli"
    || session.source === "kimi-cli"
    || session.source === "pi-desktop"
    || session.source === "qwen-code"
    || session.source === "gemini-cli"
    || session.source === "antigravity"
    || session.source === "antigravity-cli";
}

export function canDeleteSessionLocally(session: SessionEnvironmentIdentity): boolean {
  if (isReadOnlySessionSource(session)) return false;
  if (session.environmentKind === "ssh" && session.sourceAvailable !== false) return false;
  if (session.sourceAvailable !== false && isSharedSessionSourceDatabase(session)) {
    // Only local Hermes supports targeted SQLite row deletion via deleteHermesSessions.
    return session.source === "hermes" && session.environmentKind === "local";
  }
  return true;
}

/** Codex projections share one source database across all paginated threads. */
export function isCodexSqliteSession(session: Pick<SessionEnvironmentIdentity, "source" | "filePath">): boolean {
  return ["codex-cli", "codex-app", "tcodex-cli"].includes(session.source ?? "")
    && /(?:^|[\\/])thread_history_1\.sqlite$/iu.test(session.filePath ?? "");
}

/** Sources whose filePath points at a multi-session SQLite database, not a single-session file. */
export function isSharedSessionSourceDatabase(
  session: Pick<SessionEnvironmentIdentity, "source"> & { filePath?: string | null },
): boolean {
  const source = session.source;
  const filePath = session.filePath ?? "";
  if (isCodexSqliteSession(session) || source === "hermes" || source === "opencode-cli" || source === "codewiz-cli") return true;
  if (source === "pi-desktop" && /(^|[\\/])pi\.sqlite$/iu.test(filePath)) return true;
  return source === "cursor-agent" && /(^|[\\/])state\.vscdb$/i.test(filePath);
}

export function remoteSessionKey(environment: SessionEnvironment, source: SessionSource | "codewiz", rawId: string): string {
  if (environment.kind !== "ssh" && environment.kind !== "wsl") {
    throw new Error("Remote session key requires an SSH or WSL environment.");
  }
  return `${environment.kind}:${environment.id}:${source}:${rawId}`;
}
