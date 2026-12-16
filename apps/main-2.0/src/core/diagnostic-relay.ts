import { setTimeout as delay } from "node:timers/promises";
import { endpointPathForProtocol } from "./gateway-protocol";
import { buildUpstreamUrl, type ResolvedGatewayRoute } from "./model-gateway";

export type DiagnosticRelay = Pick<ResolvedGatewayRoute, "baseUrl" | "apiKey" | "protocol">;
export type DiagnosticSend = (url: string, init: RequestInit) => Promise<Response>;

/** Records the first status showing that an account cannot serve requests, shared by every check of that account in one batch. */
export interface AccountGate {
  status?: number;
}

const MAX_RESPONSE_BYTES = 1024 * 1024;
const ACCOUNT_STATUSES = new Set([401, 402, 403]);
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);
const RETRIES = 2;

/** The URL the app's own traffic uses for this relay, so a check reaches the same endpoint. */
export function diagnosticRelayUrl(relay: DiagnosticRelay): string {
  return buildUpstreamUrl(relay.baseUrl, endpointPathForProtocol(relay.protocol));
}

async function bounded(response: Response): Promise<Response> {
  const reader = response.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (reader) {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > MAX_RESPONSE_BYTES) {
          await reader.cancel();
          throw new Error("Diagnostic response too large.");
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
  }
  const { status, statusText, headers } = response;
  return new Response(NULL_BODY_STATUSES.has(status) ? null : Buffer.concat(chunks), { status, statusText, headers });
}

/**
 * Fetch for ccfingerprint's request loop. Its own retries are turned off because their back-off ignores cancellation;
 * this keeps the same policy (two retries on 429, 5xx and network errors) with cancellable waits, refuses redirects,
 * bounds response bodies and answers locally once the account has failed authentication or payment.
 */
export function relaySender(signal: AbortSignal, gate: AccountGate): DiagnosticSend {
  return async (url, init) => {
    const stop = init.signal ? AbortSignal.any([signal, init.signal]) : signal;
    for (let attempt = 0; ; attempt++) {
      stop.throwIfAborted();
      if (gate.status) return new Response(null, { status: gate.status });
      let response: Response | undefined;
      try {
        response = await fetch(url, { ...init, redirect: "error", signal: stop });
      } catch (error) {
        if (stop.aborted || attempt >= RETRIES) throw error;
      }
      if (response) {
        if (ACCOUNT_STATUSES.has(response.status)) gate.status = response.status;
        if ((response.status !== 429 && response.status < 500) || attempt >= RETRIES) return bounded(response);
        await response.body?.cancel();
      }
      await delay(1500 * 2 ** attempt, undefined, { signal: stop });
    }
  };
}
