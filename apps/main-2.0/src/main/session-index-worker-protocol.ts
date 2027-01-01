import type { IndexStatus } from "../core/indexer";
import type { SessionLoadOptions } from "../core/session-loader";
import type { StorageCompactionState } from "../core/sqlite/storage-compaction";

export interface SessionIndexWorkerData {
  connectionUrl: string;
  userDataPath: string;
}

// Only discovery settings cross this boundary, never loaded session contents or callbacks.
export type SessionIndexWorkerOptions = Pick<SessionLoadOptions,
  | "homeDir" | "includeTclaude" | "includeTcodex"
  | "includeCodeBuddyCli" | "includeWorkBuddy" | "includeCodeWizCli"
  | "includeOpenClaw" | "includeHermes" | "includeOpenCode" | "includeZcode"
  | "includePi" | "includePiDesktop" | "includeOmp" | "includeKimiCli" | "includeQwenCode" | "includeGeminiCli" | "includeAntigravity" | "includeAntigravityCli"
  | "includeCursorAgent" | "includeTrae" | "includeQoder" | "includeDeepSeekCli" | "codexIncludeArchived"
>;

export type SessionIndexWorkerRequest = SessionIndexRequest | StorageCompactionRequest;

export interface StorageCompactionRequest {
  type: "compact";
  requestId: number;
  reclaimSpace: boolean;
}

export interface SessionIndexRequest {
  type: "index";
  requestId: number;
  loadOptions: SessionIndexWorkerOptions;
  retryFailures: boolean;
}

export type SessionIndexWorkerResponse =
  | { type: "progress"; requestId: number; status: IndexStatus }
  | { type: "environments-changed"; requestId: number }
  | { type: "result"; requestId: number; status: IndexStatus }
  | { type: "compacted"; requestId: number; state: StorageCompactionState }
  | { type: "error"; requestId: number; error: string };
