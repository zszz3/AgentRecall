import fs from "node:fs";
import zlib from "node:zlib";

export interface JsonlScanResult {
  startOffset: number;
  committedOffset: number;
  fileSize: number;
  malformedLines: number;
}

const PREFIX_HEAD_SAMPLE_BYTES = 4 * 1024;
const PREFIX_BOUNDARY_OVERLAP_BYTES = 128;
const PREFIX_EXACT_CONCAT_LIMIT_BYTES = 64 * 1024;

/**
 * Evaluates `shouldSkipLinePrefix` in O(1) memory per chunk even on 20+ MB lines:
 * - For lines <= 64 KiB, passes the exact accumulated prefix.
 * - Beyond 64 KiB, passes `[headSample (4 KiB), prevChunkOverlap (128 B), tail]` so
 *   record-type markers near byte 0 combined with mid-stream markers (even straddling
 *   chunk boundaries) match without O(N^2) gigabyte buffer copies.
 */
function buildPrefixProbe(
  pendingParts: readonly Buffer[],
  pendingBytes: number,
  headSample: Buffer | null,
  prevOverlap: Buffer | null,
  tail: Buffer,
): Buffer {
  if (pendingBytes === 0) return tail;
  if (pendingBytes + tail.length <= PREFIX_EXACT_CONCAT_LIMIT_BYTES) {
    return Buffer.concat([...pendingParts, tail], pendingBytes + tail.length);
  }
  const parts: Buffer[] = [];
  let length = 0;
  if (headSample && headSample.length > 0) {
    parts.push(headSample);
    length += headSample.length;
  }
  if (prevOverlap && prevOverlap.length > 0) {
    parts.push(prevOverlap);
    length += prevOverlap.length;
  }
  parts.push(tail);
  length += tail.length;
  return Buffer.concat(parts, length);
}

function updatePrefixSamples(
  headSample: Buffer | null,
  tailCopy: Buffer,
): { headSample: Buffer; prevOverlap: Buffer } {
  let nextHead: Buffer;
  if (!headSample || headSample.length === 0) {
    nextHead = tailCopy.length <= PREFIX_HEAD_SAMPLE_BYTES
      ? tailCopy
      : tailCopy.subarray(0, PREFIX_HEAD_SAMPLE_BYTES);
  } else if (headSample.length < PREFIX_HEAD_SAMPLE_BYTES) {
    const needed = PREFIX_HEAD_SAMPLE_BYTES - headSample.length;
    const slice = tailCopy.subarray(0, Math.min(needed, tailCopy.length));
    nextHead = Buffer.concat([headSample, slice], headSample.length + slice.length);
  } else {
    nextHead = headSample;
  }
  const prevOverlap = tailCopy.length <= PREFIX_BOUNDARY_OVERLAP_BYTES
    ? tailCopy
    : tailCopy.subarray(tailCopy.length - PREFIX_BOUNDARY_OVERLAP_BYTES);
  return { headSample: nextHead, prevOverlap };
}

export function scanCompleteJsonl(
  filePath: string,
  options: {
    startOffset?: number;
    chunkSize?: number;
    shouldSkipLinePrefix?(prefix: Buffer): boolean;
    shouldParseLine?(line: Buffer): boolean;
    onRecord(record: unknown): void;
  },
): JsonlScanResult {
  const startOffset = options.startOffset ?? 0;
  const chunkSize = Math.max(1, options.chunkSize ?? 64 * 1024);
  const fileSize = fs.statSync(filePath).size;
  if (!Number.isSafeInteger(startOffset) || startOffset < 0 || startOffset > fileSize) {
    throw new RangeError(`Invalid JSONL start offset ${startOffset} for ${fileSize}-byte file.`);
  }

  const descriptor = fs.openSync(filePath, "r");
  let position = startOffset;
  let committedOffset = startOffset;
  let malformedLines = 0;
  let pendingParts: Buffer[] = [];
  let pendingBytes = 0;
  let headSample: Buffer | null = null;
  let prevOverlap: Buffer | null = null;
  let skippingLine = false;
  // Reuse one read buffer across chunks; copy only incomplete boundary tails.
  const readBuffer = Buffer.allocUnsafe(Math.min(chunkSize, Math.max(1, fileSize - startOffset)));

  const resetPending = (): void => {
    pendingParts = [];
    pendingBytes = 0;
    headSample = null;
    prevOverlap = null;
  };

  try {
    while (position < fileSize) {
      const toRead = Math.min(readBuffer.length, fileSize - position);
      const bytesRead = fs.readSync(descriptor, readBuffer, 0, toRead, position);
      if (bytesRead <= 0) throw new Error(`Unexpected end of JSONL file at byte ${position}.`);
      const content = readBuffer.subarray(0, bytesRead);
      let lineStart = 0;

      while (lineStart < content.length) {
        const newline = content.indexOf(0x0a, lineStart);
        if (newline < 0) {
          const tail = content.subarray(lineStart);
          if (!skippingLine && tail.length > 0) {
            if (options.shouldSkipLinePrefix) {
              const probe = buildPrefixProbe(pendingParts, pendingBytes, headSample, prevOverlap, tail);
              if (options.shouldSkipLinePrefix(probe)) {
                resetPending();
                skippingLine = true;
                break;
              }
            }
            const tailCopy = Buffer.from(tail);
            if (options.shouldSkipLinePrefix) {
              const samples = updatePrefixSamples(headSample, tailCopy);
              headSample = samples.headSample;
              prevOverlap = samples.prevOverlap;
            }
            pendingParts.push(tailCopy);
            pendingBytes += tailCopy.length;
          }
          break;
        }

        if (skippingLine) {
          skippingLine = false;
          committedOffset = position + newline + 1;
          lineStart = newline + 1;
          continue;
        }
        const lineTail = content.subarray(lineStart, newline);
        const line = pendingBytes > 0
          ? Buffer.concat([...pendingParts, lineTail], pendingBytes + lineTail.length)
          : lineTail;
        resetPending();
        const normalized = line.at(-1) === 0x0d ? line.subarray(0, -1) : line;
        if (options.shouldParseLine?.(normalized) === false) {
          committedOffset = position + newline + 1;
          lineStart = newline + 1;
          continue;
        }
        const text = normalized.toString("utf8");
        if (text.trim()) {
          let record: unknown;
          try {
            record = JSON.parse(text) as unknown;
          } catch {
            malformedLines += 1;
            committedOffset = position + newline + 1;
            lineStart = newline + 1;
            continue;
          }
          options.onRecord(record);
        }
        committedOffset = position + newline + 1;
        lineStart = newline + 1;
      }

      position += bytesRead;
    }
    if (pendingBytes > 0) {
      const pending = pendingParts.length === 1
        ? pendingParts[0]!
        : Buffer.concat(pendingParts, pendingBytes);
      resetPending();
      if (options.shouldParseLine?.(pending) === false) {
        committedOffset = fileSize;
      } else {
        const line = pending.toString("utf8").trim();
        if (line) {
          let record: unknown;
          let complete = false;
          try {
            record = JSON.parse(line) as unknown;
            complete = true;
          } catch {
            // Leave an incomplete final JSON value behind the committed cursor.
          }
          if (complete) {
            options.onRecord(record);
            committedOffset = fileSize;
          }
        }
      }
    }
  } finally {
    fs.closeSync(descriptor);
  }

  return { startOffset, committedOffset, fileSize, malformedLines };
}


export async function scanCompleteJsonlAsync(
  filePath: string,
  options: {
    startOffset?: number;
    chunkSize?: number;
    shouldSkipLinePrefix?(prefix: Buffer): boolean;
    shouldParseLine?(line: Buffer): boolean;
    onRecord(record: unknown): void;
  },
): Promise<JsonlScanResult> {
  const startOffset = options.startOffset ?? 0;
  const chunkSize = Math.max(1, options.chunkSize ?? 8 * 1024 * 1024);
  const fileSize = (await fs.promises.stat(filePath)).size;
  if (!Number.isSafeInteger(startOffset) || startOffset < 0 || startOffset > fileSize) {
    throw new RangeError(`Invalid JSONL start offset ${startOffset} for ${fileSize}-byte file.`);
  }

  const handle = await fs.promises.open(filePath, "r");
  let position = startOffset;
  let committedOffset = startOffset;
  let malformedLines = 0;
  let pendingParts: Buffer[] = [];
  let pendingBytes = 0;
  let headSample: Buffer | null = null;
  let prevOverlap: Buffer | null = null;
  let skippingLine = false;
  let sliceStartedAt = Date.now();
  const readBuffer = Buffer.allocUnsafe(Math.min(chunkSize, Math.max(1, fileSize - startOffset)));

  const resetPending = (): void => {
    pendingParts = [];
    pendingBytes = 0;
    headSample = null;
    prevOverlap = null;
  };

  const yieldIfNeeded = async (): Promise<void> => {
    if (Date.now() - sliceStartedAt < 8) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
    sliceStartedAt = Date.now();
  };

  const parseLine = (line: Buffer, nextOffset: number): void => {
    const normalized = line.at(-1) === 0x0d ? line.subarray(0, -1) : line;
    if (options.shouldParseLine?.(normalized) === false) {
      committedOffset = nextOffset;
      return;
    }
    const text = normalized.toString("utf8");
    if (text.trim()) {
      let record: unknown;
      try {
        record = JSON.parse(text) as unknown;
      } catch {
        malformedLines += 1;
        committedOffset = nextOffset;
        return;
      }
      options.onRecord(record);
    }
    committedOffset = nextOffset;
  };

  try {
    while (position < fileSize) {
      const toRead = Math.min(readBuffer.length, fileSize - position);
      const { bytesRead } = await handle.read(readBuffer, 0, toRead, position);
      if (bytesRead <= 0) throw new Error(`Unexpected end of JSONL file at byte ${position}.`);
      const content = readBuffer.subarray(0, bytesRead);
      let lineStart = 0;

      while (lineStart < content.length) {
        const newline = content.indexOf(0x0a, lineStart);
        if (newline < 0) {
          const tail = content.subarray(lineStart);
          if (!skippingLine && tail.length > 0) {
            if (options.shouldSkipLinePrefix) {
              const probe = buildPrefixProbe(pendingParts, pendingBytes, headSample, prevOverlap, tail);
              if (options.shouldSkipLinePrefix(probe)) {
                resetPending();
                skippingLine = true;
                break;
              }
            }
            const tailCopy = Buffer.from(tail);
            if (options.shouldSkipLinePrefix) {
              const samples = updatePrefixSamples(headSample, tailCopy);
              headSample = samples.headSample;
              prevOverlap = samples.prevOverlap;
            }
            pendingParts.push(tailCopy);
            pendingBytes += tailCopy.length;
          }
          break;
        }
        if (skippingLine) {
          skippingLine = false;
          committedOffset = position + newline + 1;
          lineStart = newline + 1;
          continue;
        }
        const lineTail = content.subarray(lineStart, newline);
        const line = pendingBytes > 0
          ? Buffer.concat([...pendingParts, lineTail], pendingBytes + lineTail.length)
          : lineTail;
        resetPending();
        parseLine(line, position + newline + 1);
        await yieldIfNeeded();
        lineStart = newline + 1;
      }
      position += bytesRead;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }

    if (pendingBytes > 0) {
      const pending = pendingParts.length === 1
        ? pendingParts[0]!
        : Buffer.concat(pendingParts, pendingBytes);
      resetPending();
      if (options.shouldParseLine?.(pending) === false) {
        committedOffset = fileSize;
      } else {
        const line = pending.toString("utf8").trim();
        if (line) {
          let record: unknown;
          let complete = false;
          try {
            record = JSON.parse(line) as unknown;
            complete = true;
          } catch {
            // Leave an incomplete final JSON value behind the committed cursor.
          }
          if (complete) {
            options.onRecord(record);
            committedOffset = fileSize;
          }
        }
      }
    }
  } finally {
    await handle.close();
  }

  return { startOffset, committedOffset, fileSize, malformedLines };
}

interface JsonlLineScanOptions {
  shouldSkipLinePrefix?(prefix: Buffer): boolean;
  shouldParseLine?(line: Buffer): boolean;
  onRecord(record: unknown): void;
}

/**
 * Scans a Zstandard-compressed JSONL file (e.g. compacted Codex `.jsonl.zst` rollouts)
 * using the same line-skipping and JSON parsing contract as `scanCompleteJsonl`.
 */
export function scanCompleteZstdJsonl(
  filePath: string,
  options: JsonlLineScanOptions,
): JsonlScanResult {
  const fileSize = fs.statSync(filePath).size;
  const compressed = fs.readFileSync(filePath);
  const decoded = zlib.zstdDecompressSync(compressed, { maxOutputLength: 512 * 1024 * 1024 });
  let malformedLines = 0;
  let lineStart = 0;
  while (lineStart < decoded.length) {
    const newline = decoded.indexOf(0x0a, lineStart);
    const lineEnd = newline < 0 ? decoded.length : newline;
    let line = decoded.subarray(lineStart, lineEnd);
    lineStart = newline < 0 ? decoded.length : newline + 1;
    if (line.at(-1) === 0x0d) line = line.subarray(0, -1);
    if (line.length === 0) continue;
    if (options.shouldSkipLinePrefix?.(line)) continue;
    if (options.shouldParseLine?.(line) === false) continue;
    const text = line.toString("utf8");
    if (!text.trim()) continue;
    let record: unknown;
    try {
      record = JSON.parse(text) as unknown;
    } catch {
      malformedLines += 1;
      continue;
    }
    options.onRecord(record);
  }
  return { startOffset: 0, committedOffset: fileSize, fileSize, malformedLines };
}

/**
 * Streams a Zstandard-compressed JSONL file incrementally so large rollouts do
 * not need to sit uncompressed in memory at once.
 */
export async function scanCompleteZstdJsonlAsync(
  filePath: string,
  options: JsonlLineScanOptions,
): Promise<JsonlScanResult> {
  const fileSize = (await fs.promises.stat(filePath)).size;
  const fileStream = fs.createReadStream(filePath);
  const decompress = zlib.createZstdDecompress();
  fileStream.on("error", (error) => decompress.destroy(error));
  fileStream.pipe(decompress);

  let malformedLines = 0;
  let pendingParts: Buffer[] = [];
  let pendingBytes = 0;
  let headSample: Buffer | null = null;
  let prevOverlap: Buffer | null = null;
  let skippingLine = false;
  let sliceStartedAt = Date.now();

  const resetPending = (): void => {
    pendingParts = [];
    pendingBytes = 0;
    headSample = null;
    prevOverlap = null;
  };

  const parseLine = (line: Buffer): void => {
    const normalized = line.at(-1) === 0x0d ? line.subarray(0, -1) : line;
    if (options.shouldParseLine?.(normalized) === false) return;
    const text = normalized.toString("utf8");
    if (!text.trim()) return;
    let record: unknown;
    try {
      record = JSON.parse(text) as unknown;
    } catch {
      malformedLines += 1;
      return;
    }
    options.onRecord(record);
  };

  try {
    for await (const rawChunk of decompress) {
      const content = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk as Uint8Array);
      let lineStart = 0;
      while (lineStart < content.length) {
        const newline = content.indexOf(0x0a, lineStart);
        if (newline < 0) {
          const tail = content.subarray(lineStart);
          if (!skippingLine && tail.length > 0) {
            if (options.shouldSkipLinePrefix) {
              const probe = buildPrefixProbe(pendingParts, pendingBytes, headSample, prevOverlap, tail);
              if (options.shouldSkipLinePrefix(probe)) {
                resetPending();
                skippingLine = true;
                break;
              }
            }
            const tailCopy = Buffer.from(tail);
            if (options.shouldSkipLinePrefix) {
              const samples = updatePrefixSamples(headSample, tailCopy);
              headSample = samples.headSample;
              prevOverlap = samples.prevOverlap;
            }
            pendingParts.push(tailCopy);
            pendingBytes += tailCopy.length;
          }
          break;
        }
        if (skippingLine) {
          skippingLine = false;
          lineStart = newline + 1;
          continue;
        }
        const lineTail = content.subarray(lineStart, newline);
        const line = pendingBytes > 0
          ? Buffer.concat([...pendingParts, lineTail], pendingBytes + lineTail.length)
          : lineTail;
        resetPending();
        parseLine(line);
        if (Date.now() - sliceStartedAt >= 8) {
          await new Promise<void>((resolve) => setImmediate(resolve));
          sliceStartedAt = Date.now();
        }
        lineStart = newline + 1;
      }
    }
    if (pendingBytes > 0) {
      const pending = pendingParts.length === 1 ? pendingParts[0]! : Buffer.concat(pendingParts, pendingBytes);
      resetPending();
      parseLine(pending);
    }
  } finally {
    fileStream.destroy();
    decompress.destroy();
  }

  return { startOffset: 0, committedOffset: fileSize, fileSize, malformedLines };
}
