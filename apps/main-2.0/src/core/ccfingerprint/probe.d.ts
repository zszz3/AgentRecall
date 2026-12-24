/** Per-request metadata; `error` is set when the call failed after its retries. */
export interface CallMeta {
  error?: string;
}

export interface ProbeReport {
  api: { canary: CallMeta[] };
  runs: { meta: Record<string, CallMeta> }[];
}

export interface EndpointOptions {
  baseUrl: string;
  model: string;
  apiKey: string;
  protocol: "openai" | "responses" | "anthropic";
  retries?: number;
  fetchImpl?: (url: string, init: RequestInit) => Promise<Response>;
  onProgress?: (done: number, total: number) => void;
}

export function runProbe(options: EndpointOptions & { quick?: boolean; canary?: number }): Promise<ProbeReport>;
/** One request to a full endpoint URL; failures come back as `meta.error`, never as a thrown error. */
export function callModel(options: Omit<EndpointOptions, "baseUrl" | "onProgress"> & { url: string; prompt: string; maxTokens?: number }): Promise<{ answer: string; meta: CallMeta }>;
export function failedProbe(report: ProbeReport): { first: string; unsupported: boolean } | null;
