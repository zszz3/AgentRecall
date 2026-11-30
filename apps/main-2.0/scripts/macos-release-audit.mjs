// Audit the staged release artifact, never source/home data. No secret values
// are included in errors: only the offending artifact-relative path is emitted.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { isReleaseContentPath } from "./macos-runtime-dependencies.mjs";

// These prebuilt Claude binaries all contain paths from Anthropic's runner,
// whose account name collides with GitHub's macOS runner. The CLI's postinstall
// also copies its macOS binary to the npm bin entry, despite the .exe suffix.
const CLAUDE_MACOS_BINARIES = new Set([
  "Contents/Resources/app/node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64/claude",
  "Contents/Resources/app/node_modules/@anthropic-ai/claude-code-darwin-arm64/claude",
  "Contents/Resources/app/node_modules/@anthropic-ai/claude-code/bin/claude.exe",
]);
const UPSTREAM_BUILD_PATHS = [
  "/Users/runner/work/apps/apps/packages/desktop/claude-swift/",
  "/Users/runner/work/apps/apps/packages/desktop/computer-use-input/target/",
  "/Users/runner/.cargo/registry/src/index.crates.io-1949cf8c6b5b557f/",
].map(value => Buffer.from(value));
const UPSTREAM_PATH_LOOKAHEAD = Math.max(...UPSTREAM_BUILD_PATHS.map(value => value.length));

// A different account can share the build user's name as a prefix.
function containsHomePath(content, home, eof, upstreamPaths) {
  for (let start = 0; ; ) {
    const match = content.indexOf(home, start);
    if (match === -1) return false;
    const end = match + home.length;
    // Defer a possible upstream path at a chunk boundary until its prefix
    // is fully available. The retained tail is larger than the lookahead.
    if (upstreamPaths.length && !eof && content.length - match < UPSTREAM_PATH_LOOKAHEAD) return false;
    if (upstreamPaths.some(prefix => content.subarray(match, match + prefix.length).equals(prefix))) {
      start = end;
      continue;
    }
    if (end === content.length) return eof;
    const next = content[end];
    const continuesName = next >= 0x80 || next === 0x2d || next === 0x2e || next === 0x5f
      || (next >= 0x30 && next <= 0x39) || (next >= 0x41 && next <= 0x5a) || (next >= 0x61 && next <= 0x7a);
    if (!continuesName) return true;
    start = end;
  }
}

export async function auditMacosRelease(appPath) {
  const root = await fs.realpath(appPath);
  const realHome = os.userInfo().homedir;
  const forbiddenHome = [realHome, realHome.replace(/^\/Users\//, "/System/Volumes/Data/Users/")].map(value => Buffer.from(value));
  const sizes = { electron: 0, dependencies: 0, appResources: 0, other: 0, total: 0 };
  let files = 0;
  async function visit(directory) {
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      const relative = path.relative(root, file).split(path.sep).join("/");
      if (entry.isSymbolicLink()) {
        const target = await fs.realpath(file);
        if (!target.startsWith(root + path.sep)) throw new Error(`Artifact link escapes app: ${relative}`);
        continue;
      }
      const inApp = relative.startsWith("Contents/Resources/app/");
      if (inApp && !isReleaseContentPath(relative.slice("Contents/Resources/app/".length))) throw new Error(`Unwanted release content: ${relative}`);
      if (entry.isDirectory()) { await visit(file); continue; }
      if (!entry.isFile()) throw new Error(`Unexpected artifact entry: ${relative}`);
      files++;
      const stat = await fs.stat(file);
      sizes.total += stat.size;
      const category = relative.startsWith("Contents/Frameworks/") || relative.startsWith("Contents/MacOS/") ? "electron"
        : relative.startsWith("Contents/Resources/app/node_modules/") ? "dependencies"
        : relative.startsWith("Contents/Resources/app/") ? "appResources" : "other";
      sizes[category] += stat.size;
      const upstreamPaths = CLAUDE_MACOS_BINARIES.has(relative) ? UPSTREAM_BUILD_PATHS : [];
      // Streaming scans also cover native binaries and large generated bundles.
      const handle = await fs.open(file, "r");
      try {
        let tail = Buffer.alloc(0);
        const buffer = Buffer.alloc(1024 * 1024);
        for (;;) {
          const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
          const content = Buffer.concat([tail, buffer.subarray(0, bytesRead)]);
          if (forbiddenHome.some(value => containsHomePath(content, value, bytesRead === 0, upstreamPaths))) {
            throw new Error(`Build-host home path in artifact: ${relative}`);
          }
          if (!bytesRead) break;
          const text = content.toString("utf8");
          if (/-----BEGIN (?:RSA |EC |OPENSSH |DSA |ENCRYPTED )?PRIVATE KEY-----\r?\n[A-Za-z0-9+/]{32,}/.test(text)
            || /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{60,}|sk-proj-[A-Za-z0-9_-]{40,})\b/.test(text)) {
            throw new Error(`Credential-like material in artifact: ${relative}`);
          }
          tail = content.subarray(Math.max(0, content.length - 512));
        }
      } finally { await handle.close(); }
    }
  }
  await visit(root);
  return { status: "PASS", files, sizes, checks: ["closed app symlinks", "no excluded test/source artifacts", "no build-host home paths", "no private keys or recognized token patterns"],
    boundary: "Allowlisted build inputs plus content checks; not proof against every possible secret format." };
}
