import type { SessionEnvironment } from "./types";

export const COLLECTION_TIMEOUT_SECONDS = { default: 90, min: 10, max: 3600 } as const;
// The collector still decodes the whole output into a single V8 string.
export const COLLECTION_MAX_BUFFER_MIB = { default: 128, min: 1, max: 256 } as const;

/** Resolves legacy snapshots and validates values at the environment persistence boundary. */
export function environmentCollectionLimits(
  input: Pick<SessionEnvironment, "collectionTimeoutSeconds" | "collectionMaxBufferMiB">,
): { collectionTimeoutSeconds: number; collectionMaxBufferMiB: number } {
  const collectionTimeoutSeconds = input.collectionTimeoutSeconds === undefined
    ? COLLECTION_TIMEOUT_SECONDS.default : input.collectionTimeoutSeconds;
  const collectionMaxBufferMiB = input.collectionMaxBufferMiB === undefined
    ? COLLECTION_MAX_BUFFER_MIB.default : input.collectionMaxBufferMiB;
  if (!Number.isInteger(collectionTimeoutSeconds)
    || collectionTimeoutSeconds < COLLECTION_TIMEOUT_SECONDS.min || collectionTimeoutSeconds > COLLECTION_TIMEOUT_SECONDS.max) {
    throw new Error("Collection timeout must be an integer from 10 to 3600 seconds.");
  }
  if (!Number.isInteger(collectionMaxBufferMiB)
    || collectionMaxBufferMiB < COLLECTION_MAX_BUFFER_MIB.min || collectionMaxBufferMiB > COLLECTION_MAX_BUFFER_MIB.max) {
    throw new Error(`Collection output buffer must be an integer from ${COLLECTION_MAX_BUFFER_MIB.min} to ${COLLECTION_MAX_BUFFER_MIB.max} MiB.`);
  }
  return { collectionTimeoutSeconds, collectionMaxBufferMiB };
}
