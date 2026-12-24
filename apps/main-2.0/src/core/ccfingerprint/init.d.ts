export interface Dataset {
  version: string;
  self_declare: unknown[];
  knowledge: unknown[];
  capability: unknown[];
  behavior: unknown[];
}

export function loadDataset(): Dataset;
export function probeSet(dataset: Dataset, set: "quick" | "full"): Dataset;
