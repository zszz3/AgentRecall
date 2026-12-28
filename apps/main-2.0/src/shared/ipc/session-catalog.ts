import { z } from "zod";
import type { SessionModelFilter } from "../../core/types";
import { defineIpcRequest } from "./contract";

export const sessionOriginSchema = z.enum(["ordinary", "agentrecall", "automatic", "all"]);

export const modelUsageFilterSchema: z.ZodType<SessionModelFilter> = z.strictObject({
  model: z.string().trim().min(1).max(1024),
  range: z.strictObject({
    period: z.enum(["today", "sevenDay", "thirtyDay", "allTime"]),
    since: z.int().nullable(),
    until: z.int(),
  }).refine(({ period, since, until }) => period === "allTime" ? since === null : since !== null && since <= until),
});

export const SESSION_CATALOG_IPC = {
  listDetectedSources: defineIpcRequest("sources:detected", z.tuple([sessionOriginSchema])),
  listObservabilityIssues: defineIpcRequest("stats:issues", z.tuple([z.enum(["thirtyDay", "allTime"])])),
  getObservabilityIssueSteps: defineIpcRequest("stats:issue-steps", z.tuple([z.strictObject({
    turnId: z.string().min(1).max(1024),
    spanId: z.string().min(1).max(1024).nullable(),
    around: z.strictObject({
      at: z.number(),
      previousAt: z.number(),
      isSubagent: z.boolean(),
      callIds: z.array(z.string().min(1).max(1024)).max(16),
      toolNames: z.array(z.string().max(1024)).max(16),
    }).optional(),
  })])),
} as const;
