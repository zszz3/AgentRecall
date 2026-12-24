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
} as const;
