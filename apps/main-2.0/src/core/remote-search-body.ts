import { inflateSync } from "node:zlib";
import type { SshSearchUpdate } from "./types";

// The collector and backfill read the same visible branch. Hash newline-delimited
// messages so edits, rollbacks and branch changes invalidate a retained prefix.
export const REMOTE_SEARCH_BODY_PY = String.raw`import base64
import hashlib
import zlib

def message_event(index, parsed):
  event = {"index": index, "timestamp": _tok_timestamp(parsed["timestamp"])}
  if index_search_text:
    event["_text"] = (parsed["role"], parsed["content"])
  return event

def emit(record):
  global search_page
  events = record.get("messageEvents")
  if search_request and events is None:
    return
  if events is not None and index_search_text:
    digest = hashlib.sha256()
    pairs = []
    prefix_count = search_request.get("count", 0)
    prefix_matches = False
    for index, event in enumerate(events):
      pair = event.pop("_text")
      if search_request:
        pairs.append(pair)
      encoded = json.dumps(pair, ensure_ascii=True, separators=(",", ":")).encode("ascii")
      digest.update(encoded)
      digest.update(b"\n")
      if index + 1 == prefix_count:
        prefix_matches = digest.hexdigest() == search_request.get("previous")
    record["searchDigest"] = digest.hexdigest()
    if search_request:
      if record["rawId"] != search_request["rawId"] or record["searchDigest"] != search_request["digest"]:
        raise ValueError("Session changed during search indexing")
      start = search_request["offset"]
      if start < 0:
        start = prefix_count if prefix_matches else 0
      # Cap the complete uncompressed JSON page as well as the SSH output.
      # A single large message can use the environment's configured allowance.
      parts = []
      length = 2
      maximum = search_request["maxBytes"]
      for index in range(start, len(pairs)):
        role, content = pairs[index]
        item = json.dumps([role, content], ensure_ascii=False, separators=(",", ":")).encode("utf-8", errors="backslashreplace")
        if parts and length + len(item) + 1 > min(8 * 1024 * 1024, maximum):
          break
        length += len(item) + (1 if parts else 0)
        if length > maximum:
          search_page = {"error": "message-too-large"}
          return
        parts.append(item)
      packed = zlib.compress(b"[" + b",".join(parts) + b"]")
      search_page = {"offset": start, "digest": record["searchDigest"],
        "messages": base64.b64encode(packed).decode("ascii")}
      return
  print(json.dumps(record, ensure_ascii=False))`;

export interface SearchBodyRequest {
  kind: string;
  source: string;
  path: string;
  rawId: string;
  digest: string;
  previous: string | null;
  count: number;
  offset: number;
  maxBytes: number;
}

export async function readSshSearchUpdate(
  request: SearchBodyRequest,
  messageCount: number,
  initial: { output: string; maxBytes: number },
  fetchNext: (request: SearchBodyRequest) => Promise<string>,
): Promise<SshSearchUpdate> {
  const { digest } = request;
  const update: SshSearchUpdate = { previousDigest: request.previous, digest, offset: 0, messages: [] };
  let firstPage = true;
  do {
    const pageLimit = firstPage ? initial.maxBytes : request.maxBytes;
    const retrySingle = pageLimit < request.maxBytes;
    const output = firstPage ? initial.output : await fetchNext(request);
    firstPage = false;
    let page: unknown;
    try {
      page = JSON.parse(output);
    } catch {
      // JSON syntax errors can quote private remote output.
      throw new Error("The SSH session returned an unreadable search page. Sync again.");
    }
    if (page && typeof page === "object" && "error" in page && page.error === "message-too-large") {
      if (retrySingle) continue;
      throw new Error("An SSH search message exceeds the collection buffer. Increase the buffer in connection settings.");
    }
    if (!page || typeof page !== "object" || !("digest" in page) || page.digest !== digest
      || !("offset" in page) || typeof page.offset !== "number" || !Number.isSafeInteger(page.offset)
      || !("messages" in page) || typeof page.messages !== "string") {
      throw new Error("The SSH session changed or returned an invalid search page. Sync again.");
    }
    const offset = page.offset;
    let messages: unknown;
    try {
      messages = JSON.parse(inflateSync(Buffer.from(page.messages, "base64"), { maxOutputLength: pageLimit }).toString("utf8"));
    } catch {
      throw new Error("The SSH search page is corrupt or exceeds the collection buffer.");
    }
    if (!Array.isArray(messages) || (request.offset < 0 ? offset !== 0 && offset !== request.count : offset !== request.offset)
      || offset + messages.length > messageCount || (!messages.length && offset < messageCount)) {
      throw new Error("Incomplete SSH search page. Sync again.");
    }
    if (request.offset < 0) update.offset = offset;
    for (const pair of messages) {
      if (!Array.isArray(pair) || (pair[0] !== "user" && pair[0] !== "assistant") || typeof pair[1] !== "string") {
        throw new Error("Invalid SSH search message.");
      }
      update.messages.push({ role: pair[0], content: pair[1] });
    }
    request.offset = offset + messages.length;
  } while (request.offset < messageCount);
  return update;
}
