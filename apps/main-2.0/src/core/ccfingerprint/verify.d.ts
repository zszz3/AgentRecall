import type { Dataset } from "./init.js";
import type { ProbeReport } from "./probe.js";

export interface Verdict {
  level: "trustworthy" | "questionable" | "untrustworthy";
  confidence: number;
  capRatio: number;
  cutoff: { latestKnown: string | null };
  flags: string[];
  api?: { notes: string[]; returnedModels: { value: string; count: number }[] };
}

export function verifyReport(report: ProbeReport, dataset: Dataset): Verdict;
