import { execFile } from "node:child_process";
import type { Stats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { LegacyMemoryDataStatus } from "../../shared/ipc/legacy-memory-data";

const execFileAsync = promisify(execFile);

export interface LegacyMemoryDataServiceOptions {
  /** `<userData>/openviking`, which held the retired runtime, models and memory store. */
  dataDir: string;
  /** Home-directory pointer the retired feature wrote for its hooks and MCP tools. */
  pointerPath: string;
  removeDirectory?: (target: string) => Promise<void>;
}

/**
 * Owns the on-disk data of the retired directory Memory feature. The directory
 * can hold several gigabytes, so it is only measured and deleted when the user
 * asks; nothing here runs at startup.
 */
export class LegacyMemoryDataService {
  private removal: Promise<LegacyMemoryDataStatus> | null = null;
  private cachedStatus: LegacyMemoryDataStatus | null = null;
  private pendingStatus: Promise<LegacyMemoryDataStatus> | null = null;
  private statusGeneration = 0;

  constructor(private readonly options: LegacyMemoryDataServiceOptions) {}

  async status(): Promise<LegacyMemoryDataStatus> {
    let rootStat: Stats;
    try {
      rootStat = await fs.lstat(this.options.dataDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        this.cachedStatus = null;
        return { present: false, sizeBytes: 0 };
      }
      throw error;
    }
    if (this.cachedStatus?.present) return this.cachedStatus;
    if (!this.pendingStatus) {
      const generation = this.statusGeneration;
      this.pendingStatus = this.measurePresentStatus(rootStat, generation).finally(() => {
        if (this.statusGeneration === generation) this.pendingStatus = null;
      });
    }
    return this.pendingStatus;
  }

  /** Overlapping requests share the running deletion; a failed deletion can be retried. */
  remove(): Promise<LegacyMemoryDataStatus> {
    this.removal ??= this.performRemoval().finally(() => {
      this.removal = null;
    });
    return this.removal;
  }

  private async measurePresentStatus(rootStat: Stats, generation: number): Promise<LegacyMemoryDataStatus> {
    const sizeBytes = rootStat.isDirectory()
      ? await measureDirectoryBytes(this.options.dataDir)
      : rootStat.size;
    const status: LegacyMemoryDataStatus = { present: true, sizeBytes };
    if (this.statusGeneration === generation) {
      this.cachedStatus = status;
    }
    return status;
  }

  private async performRemoval(): Promise<LegacyMemoryDataStatus> {
    this.statusGeneration += 1;
    this.cachedStatus = null;
    this.pendingStatus = null;
    const removeDirectory = this.options.removeDirectory
      ?? ((target: string) => fs.rm(target, { recursive: true, force: true }));
    // fs.rm removes symbolic links themselves and never descends into their targets.
    await removeDirectory(this.options.dataDir);
    await fs.rm(this.options.pointerPath, { force: true });
    return this.status();
  }
}

/**
 * Uses POSIX `du -sk` off the JS event loop when available (thousands of files
 * in retired runtimes make serial JS `lstat` take seconds), falling back to a
 * JS directory walk on Windows or if `du` is unavailable.
 */
async function measureDirectoryBytes(root: string): Promise<number> {
  if (process.platform !== "win32") {
    const duBytes = await tryPosixDuBytes(root);
    if (duBytes !== null) return duBytes;
  }
  return walkDirectorySize(root);
}

async function tryPosixDuBytes(root: string): Promise<number | null> {
  try {
    const { stdout } = await execFileAsync("du", ["-sk", path.resolve(root)], {
      timeout: 30_000,
      maxBuffer: 64 * 1024,
    });
    const match = /^\s*(\d+)\b/.exec(stdout);
    if (!match) return null;
    const kibibytes = Number(match[1]);
    return Number.isFinite(kibibytes) ? kibibytes * 1024 : null;
  } catch {
    // Missing `du`, timeout, or partial permission error falls back to the JS walk.
    return null;
  }
}

/** Symbolic links count as themselves, not their targets. */
async function walkDirectorySize(root: string): Promise<number> {
  let total = 0;
  const pending = [root];
  while (pending.length > 0) {
    const current = pending.pop()!;
    for (const entry of await fs.readdir(current, { withFileTypes: true })) {
      const entryPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        pending.push(entryPath);
        continue;
      }
      try {
        total += (await fs.lstat(entryPath)).size;
      } catch (error) {
        // A file removed while measuring no longer occupies space.
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
  }
  return total;
}
