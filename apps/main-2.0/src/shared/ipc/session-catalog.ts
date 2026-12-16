import { z } from "zod";
import { defineIpcRequest } from "./contract";

const originInput = z.enum(["ordinary", "agentrecall", "all"]);

export const SESSION_CATALOG_IPC = {
  listDetectedSources: defineIpcRequest("sources:detected", z.tuple([originInput])),
} as const;
