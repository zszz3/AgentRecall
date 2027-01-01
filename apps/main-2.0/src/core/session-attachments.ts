import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import * as os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { SessionAttachment } from "./types";

export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
export const MAX_SESSION_ATTACHMENT_BYTES = 100 * 1024 * 1024;

export interface MaterializedAttachment extends Omit<SessionAttachment, "source"> {
  cachePath: string | null;
}

export function materializeSessionAttachment(
  attachment: SessionAttachment,
  options: {
    cacheRoot: string | null;
    sessionFilePath: string;
    attachmentId: string;
    remainingSessionBytes: number;
    homeDir?: string;
    allowOmpBlob?: boolean;
    allowFileSource?: boolean;
  },
): MaterializedAttachment {
  const unavailable = (
    status: MaterializedAttachment["status"],
    sizeBytes?: number,
  ): MaterializedAttachment => ({
    id: options.attachmentId,
    fileName: attachment.fileName,
    mimeType: attachment.mimeType,
    previewKind: attachment.previewKind,
    status,
    sizeBytes,
    ...(attachment.remoteObjectKey ? { remoteObjectKey: attachment.remoteObjectKey } : {}),
    ...(attachment.sha256 ? { sha256: attachment.sha256 } : {}),
    cachePath: null,
  });
  if (!options.cacheRoot || !attachment.source) return unavailable("missing");

  let bytes: Buffer;
  let expectedDigest: string | undefined;
  if (attachment.source.kind === "inline") {
    // OMP stores an image's content address in its otherwise base64-only `data` field.
    if (attachment.previewKind === "image" && attachment.source.value.startsWith("blob:")) {
      const digest = /^blob:sha256:([a-f0-9]{64})$/u.exec(attachment.source.value)?.[1];
      if (!digest || !options.allowOmpBlob) return unavailable("missing");
      const blob = readOmpImageBlob(digest, options);
      if (!Buffer.isBuffer(blob)) return unavailable(blob.status, blob.sizeBytes);
      bytes = blob;
      expectedDigest = digest;
    } else {
      try {
        bytes = Buffer.from(attachment.source.value, "base64");
      } catch {
        return unavailable("missing");
      }
    }
  } else {
    if (options.allowFileSource === false) return unavailable("missing");
    const sourcePath = decodeAttachmentPath(attachment.source.value);
    if (!sourcePath || !isTrustedAttachmentPath(sourcePath, options.sessionFilePath, options.homeDir)) {
      return unavailable("unsafe");
    }
    try {
      const stat = lstatSync(sourcePath);
      if (!stat.isFile() || stat.isSymbolicLink()) return unavailable("unsafe");
      if (stat.size > MAX_ATTACHMENT_BYTES || stat.size > options.remainingSessionBytes) {
        return unavailable("too_large", stat.size);
      }
      bytes = Buffer.alloc(0);
      const cachePath = attachmentCachePath(options.cacheRoot, sourcePath, attachment.fileName);
      mkdirSync(path.dirname(cachePath), { recursive: true });
      if (!existsSync(cachePath)) copyFileSync(sourcePath, cachePath);
      return {
        id: options.attachmentId,
        fileName: attachment.fileName,
        mimeType: attachment.mimeType,
        previewKind: attachment.previewKind,
        status: "available",
        sizeBytes: stat.size,
        ...(attachment.remoteObjectKey ? { remoteObjectKey: attachment.remoteObjectKey } : {}),
        ...(attachment.sha256 ? { sha256: attachment.sha256 } : {}),
        cachePath,
      };
    } catch {
      return unavailable("missing");
    }
  }

  if (bytes.length > MAX_ATTACHMENT_BYTES || bytes.length > options.remainingSessionBytes) {
    return unavailable("too_large", bytes.length);
  }
  const digest = createHash("sha256").update(bytes).digest("hex");
  if (expectedDigest && digest !== expectedDigest) return unavailable("missing");
  const extension = safeExtension(attachment.fileName);
  const cachePath = path.join(options.cacheRoot, `${digest}${extension}`);
  mkdirSync(options.cacheRoot, { recursive: true });
  if (!existsSync(cachePath)) writeFileSync(cachePath, bytes, { mode: 0o600 });
  return {
    id: options.attachmentId,
    fileName: attachment.fileName,
    mimeType: attachment.mimeType,
    previewKind: attachment.previewKind,
    status: "available",
    sizeBytes: bytes.length,
    ...(attachment.remoteObjectKey ? { remoteObjectKey: attachment.remoteObjectKey } : {}),
    ...(attachment.sha256 ? { sha256: attachment.sha256 } : {}),
    cachePath,
  };
}

function readOmpImageBlob(
  digest: string,
  options: { homeDir?: string; sessionFilePath: string; remainingSessionBytes: number },
): Buffer | { status: "missing" | "unsafe" | "too_large"; sizeBytes?: number } {
  try {
    const home = realpathSync(options.homeDir ?? os.homedir());
    const agentRoot = path.join(home, ".omp", "agent");
    const sessionPath = realpathSync(options.sessionFilePath);
    const relative = path.relative(path.join(agentRoot, "sessions"), sessionPath);
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return { status: "unsafe" };

    const blobsRoot = path.join(agentRoot, "blobs");
    if (path.relative(blobsRoot, realpathSync(blobsRoot))) return { status: "unsafe" };
    const filePath = path.join(blobsRoot, digest);
    if (!lstatSync(filePath).isFile()) return { status: "unsafe" };
    const fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile()) return { status: "unsafe" };
      if (stat.size > MAX_ATTACHMENT_BYTES || stat.size > options.remainingSessionBytes) {
        return { status: "too_large", sizeBytes: stat.size };
      }
      if (stat.size === 0) return { status: "missing" };
      const bytes = Buffer.allocUnsafe(stat.size);
      let offset = 0;
      while (offset < bytes.length) {
        const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
        if (count === 0) return { status: "missing" };
        offset += count;
      }
      return bytes;
    } finally {
      closeSync(fd);
    }
  } catch {
    return { status: "missing" };
  }
}

function decodeAttachmentPath(value: string): string | null {
  try {
    if (value.startsWith("file://")) return path.resolve(fileURLToPath(new URL(value)));
    if (!path.isAbsolute(value)) return null;
    return path.resolve(value);
  } catch {
    return null;
  }
}

function antigravityConversationRoot(sessionFilePath: string): string | null {
  const logsDir = path.dirname(path.resolve(sessionFilePath));
  const generatedDir = path.dirname(logsDir);
  const conversationDir = path.dirname(generatedDir);
  const brainDir = path.dirname(conversationDir);
  if (
    path.basename(logsDir) === "logs"
    && path.basename(generatedDir) === ".system_generated"
    && path.basename(brainDir) === "brain"
    && path.basename(conversationDir)
  ) {
    return conversationDir;
  }
  return null;
}

function isTrustedAttachmentPath(candidate: string, sessionFilePath: string, homeDir?: string): boolean {
  const defaultHome = os.homedir();
  const home = homeDir ?? defaultHome;
  const resolvedHome = path.resolve(home);
  const resolvedDefaultHome = path.resolve(defaultHome);
  const isDefaultHome =
    homeDir === undefined
    || (process.platform === "win32"
      ? resolvedHome.toLowerCase() === resolvedDefaultHome.toLowerCase()
      : resolvedHome === resolvedDefaultHome);
  const appData = isDefaultHome ? process.env.APPDATA?.trim() : undefined;
  const conversationRoot = antigravityConversationRoot(sessionFilePath);
  const roots = [
    path.dirname(sessionFilePath),
    ...(conversationRoot ? [conversationRoot] : []),
    path.join(home, ".codex"),
    path.join(home, ".claude"),
    path.join(home, ".cursor"),
    path.join(home, "Library", "Application Support", "Cursor"),
    path.join(home, "AppData", "Roaming", "Cursor"),
    ...(appData ? [path.join(appData, "Cursor")] : []),
    path.join(home, ".gemini", "antigravity"),
    path.join(home, ".gemini", "antigravity-ide"),
    path.join(home, ".gemini", "antigravity-cli"),
  ];
  return roots.some((root) => isWithin(candidate, root));
}

function canonicalizePathPreservingLeaf(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  const leaf = path.basename(resolved);
  let current = path.dirname(resolved);
  const suffix: string[] = [leaf];
  while (!existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) return resolved;
    suffix.unshift(path.basename(current));
    current = parent;
  }
  try {
    return path.join(realpathSync(current), ...suffix);
  } catch {
    return resolved;
  }
}

function isWithin(candidate: string, root: string): boolean {
  let canonicalRoot = path.resolve(root);
  try {
    if (existsSync(root)) canonicalRoot = realpathSync(root);
  } catch {
    // Keep the resolved root when it cannot be canonicalized.
  }
  const canonicalCandidate = canonicalizePathPreservingLeaf(candidate);
  const relative = path.relative(canonicalRoot, canonicalCandidate);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function attachmentCachePath(cacheRoot: string, sourcePath: string, fileName: string): string {
  const stat = lstatSync(sourcePath);
  const digest = createHash("sha256")
    .update(`${sourcePath}\0${stat.size}\0${stat.mtimeMs}`)
    .digest("hex");
  return path.join(cacheRoot, `${digest}${safeExtension(fileName)}`);
}

function safeExtension(fileName: string): string {
  const extension = path.extname(fileName).toLowerCase();
  return /^\.[a-z0-9]{1,10}$/.test(extension) ? extension : "";
}
