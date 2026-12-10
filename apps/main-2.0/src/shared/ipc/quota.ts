import { z } from "zod";
import { defineIpcRequest } from "./contract";

const optionalBooleanInput = z
  .union([z.tuple([]), z.tuple([z.boolean().optional()])])
  .transform((input): [boolean] => [input[0] ?? false]);

export type PoolAccountQuotaKind =
  | "quota"
  | "balance"
  | "unlimited"
  | "pay_as_you_go"
  | "auth_error"
  | "unsupported";

export interface PoolAccountQuotaEntry {
  key: string;
  lookupKey?: string;
  /** Per-session salted fingerprint of the underlying API key so identical keys across Gateway/Saved/Imports merge into one row. */
  accountKeyId?: string;
  kind: PoolAccountQuotaKind;
  currency?: "USD" | "CNY";
  remaining?: number;
  used?: number;
  total?: number;
  remainingPercent?: number;
  /** Secondary / 7-day rolling window remaining percentage (0..100) when reported by Sub2API / Codex / Claude relays. */
  secondaryPercent?: number;
  /** Optional wallet breakdown (e.g. DeepSeek topped_up_balance or cumulative spend when primary is daily quota). */
  secondaryAmount?: number;
  secondaryKind?: "topped_up" | "granted" | "total_used";
  expiresAt?: string;
  plan?: string;
  windowLabel?: string;
  /** Epoch milliseconds when this account was most recently active (upstream usage or local agent telemetry). */
  lastActiveAt?: number;
  /** Local agent sources where this account is currently the active selected profile. */
  activeSources?: string[];
  detail?: string;
}

export interface PoolAccountQuotaSnapshot {
  generatedAt: string;
  entries: Record<string, PoolAccountQuotaEntry>;
}

export const QUOTA_IPC = {
  get: defineIpcRequest("quota:get", optionalBooleanInput),
  pool: defineIpcRequest("quota:pool", optionalBooleanInput),
} as const;

export const QUOTA_EVENTS = {
  updated: "quota:updated",
  poolUpdated: "quota:pool-updated",
} as const;
