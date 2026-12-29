import { z } from "zod";
import { AGENT_MODEL_IMPORT_SOURCES } from "../../core/agent-model-config";
import { defineIpcRequest } from "./contract";

const targetId = z.string().regex(/^[a-f0-9]{64}$/);
export const MAX_DIAGNOSTIC_TARGETS = 32;
export const diagnosticModel = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._+:@/-]{0,159}$/)
  .refine((value) => !/^(sk-|ar-gw-|bearer|eyJ)|:\/\//i.test(value));
export const diagnosticErrors = ["request", "timeout", "quota", "auth", "unsupported"] as const;

const target = z.object({
  id: targetId,
  name: z.string().min(1).max(128),
  source: z.enum(["gateway", "saved", "import", "codex", "claude", "antigravity"]),
  /** Where the key comes from when PI-Desktop used this channel: it keeps its own encrypted. */
  keyFrom: z.array(z.enum([...AGENT_MODEL_IMPORT_SOURCES, "gateway", "saved"])).min(1).max(9).optional(),
  model: diagnosticModel,
  lastUsedAt: z.number().int().positive(),
});

const level = z.enum(["trustworthy", "questionable", "untrustworthy"]);
const finding = z.string().min(1).max(600);
const rate = z.number().min(0).max(1).nullable();

export const diagnosticReport = z.object({
  target,
  seed: z.number().int().positive(),
  dataset: z.string().min(1).max(32),
  finishedAt: z.number().int().positive(),
  requests: z.number().int().positive(),
  failed: z.number().int().nonnegative(),
  /** Most frequent failure, when any request failed. */
  error: z.enum(diagnosticErrors).nullable(),
  /** ccfingerprint identity verdict; null when every identity request failed. */
  identity: z.object({
    level,
    confidence: z.number().int().min(0).max(100),
    latestKnown: z.string().max(16).nullable(),
    returnedModels: z.array(diagnosticModel).max(8),
    flags: z.array(finding).max(24),
    notes: z.array(finding).max(24),
  }).nullable(),
  /** ccfingerprint capability verdict on seeded tasks and a long-context recall. */
  ability: z.object({
    level,
    inconclusive: z.boolean(),
    score: z.number().int().min(0).max(100).nullable(),
    easy: rate,
    medium: rate,
    hard: rate,
    context: z.object({ start: z.boolean(), middle: z.boolean(), end: z.boolean() }).nullable(),
    flags: z.array(z.object({ strong: z.boolean(), note: z.boolean(), message: finding })).max(24),
  }),
}).refine((report) => report.failed <= report.requests && (report.failed === 0) === (report.error === null));

export type DiagnosticTarget = z.infer<typeof target>;
export type DiagnosticError = (typeof diagnosticErrors)[number];
export type DiagnosticReport = z.infer<typeof diagnosticReport>;

/** Models used recently that cannot be checked: no readable key for the channel, or no command line tool to run them. */
export interface UntestableChannel {
  name: string;
  models: string[];
  reason: "key" | "cli";
}

export interface DiagnosticSnapshot {
  targets: DiagnosticTarget[];
  untestable: UntestableChannel[];
  history: DiagnosticReport[];
  requestsPerTarget: number;
}

export interface DiagnosticProgress {
  targetId: string;
  completed: number;
  total: number;
  phase: "identity" | "ability";
}

export const MODEL_DIAGNOSTIC_PROGRESS = "model-diagnostics:progress";
export const MODEL_DIAGNOSTICS_IPC = {
  get: defineIpcRequest("model-diagnostics:get", z.tuple([])),
  run: defineIpcRequest("model-diagnostics:run", z.tuple([
    z.array(targetId).min(1).max(MAX_DIAGNOSTIC_TARGETS).refine((ids) => new Set(ids).size === ids.length),
  ])),
  cancel: defineIpcRequest("model-diagnostics:cancel", z.tuple([])),
} as const;
