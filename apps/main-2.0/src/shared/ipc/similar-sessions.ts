import { z } from "zod";
import { isSessionSource } from "../../core/session-sources";
import type { SessionMatchHit, SessionSearchResult, SessionSource } from "../../core/types";
import { AGENT_RECALL_INVOCATION_SURFACES } from "../runtime-invocation";
import { defineIpcRequest } from "./contract";
import { sessionOriginSchema } from "./session-catalog";

const request = z.strictObject({
  query: z.string().trim().min(1).max(2000),
  projectPath: z.string().max(32768).optional(),
  tag: z.string().max(2000).optional(),
  source: z.union([z.enum(["all", "claude", "codex"]), z.custom<SessionSource>(isSessionSource)]).optional(),
  origin: sessionOriginSchema,
  invocationSurface: z.enum(["all", ...AGENT_RECALL_INVOCATION_SURFACES]),
  visibility: z.enum(["default", "favorites", "hidden"]),
  dateFrom: z.number().optional(),
  dateTo: z.number().optional(),
  liveStatus: z.enum(["open", "closed"]).optional(),
  liveSessionKeys: z.array(z.string().max(2000)).max(10000).optional(),
  exclude: z.array(z.string().max(2000)).max(500),
});

export type SimilarRequest = z.infer<typeof request>;
export interface SimilarMatch { session: SessionSearchResult; hit: SessionMatchHit }
export interface SimilarResult { matches: SimilarMatch[]; semantic: boolean }
export interface SimilarProgress { done: number; total: number }
/** Private to a single background run. Only a reconciled count can complete the run. */
export interface SimilarIndexBatch extends SimilarProgress { cursor?: number }
/** Background question-vector index; `failed` keeps the last progress so a retry can resume. */
export interface SemanticIndexStatus extends SimilarProgress {
  phase: "off" | "downloading" | "indexing" | "ready" | "failed";
  /** Which step failed; only set in the `failed` phase. */
  failure?: "download" | "index";
  /** Whether the model is on disk, so it can be removed while the index is off. */
  installed: boolean;
}
export type SimilarWorkerRequest =
  | { type: "index"; limit: number; previous?: SimilarIndexBatch }
  | { type: "search"; request: SimilarRequest; semantic: boolean };
export const SIMILAR = {
  search: defineIpcRequest("similar:search", z.tuple([request])),
  index: defineIpcRequest("similar:index", z.tuple([z.enum(["status", "retry", "remove"])])),
  status: "similar:index-status",
};
