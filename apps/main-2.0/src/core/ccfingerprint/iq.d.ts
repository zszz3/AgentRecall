import type { CallMeta, EndpointOptions } from "./probe.js";

export type IqLevel = "quick" | "standard" | "full";

export interface IqReport {
  /** `sheet` marks answers without usage data, which skips the reasoning-token checks. */
  source?: string;
  rounds: { results: { meta: CallMeta }[] }[];
  context: { meta: CallMeta } | null;
}

export interface IqVerdict {
  level: "trustworthy" | "questionable" | "untrustworthy";
  inconclusive: boolean;
  score: number | null;
  l1: number | null;
  l2: number | null;
  l3: number | null;
  context: { found: Record<"A" | "B" | "C", boolean>; error: string | null } | null;
  flags: { kind: string; strong: boolean; note?: boolean; message: string }[];
}

export function buildTasks(seed: number, level?: IqLevel): unknown[];
export function runIq(options: EndpointOptions & { level?: IqLevel; seed?: number }): Promise<IqReport>;
export function scoreIq(report: IqReport): IqVerdict;
