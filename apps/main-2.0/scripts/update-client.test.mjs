import assert from "node:assert/strict";
import { createServer } from "node:http";
import { execFile as execFileCallback, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFileCallback);
const temporaryDirectories = new Set();

async function temporaryDirectory(prefix) {
  const directory = await mkdtemp(path.join(tmpdir(), prefix));
  temporaryDirectories.add(directory);
  return directory;
}

after(async () => {
  await Promise.all([...temporaryDirectories].map((directory) => rm(directory, { recursive: true, force: true })));
});

async function electronFixtureExec(command, args, options) {
  if (command === process.execPath) return execFileAsync(command, args, options);
  const contents = await readFile(command, "utf8");
  if (!contents.includes("v42.3.0")) throw new Error("Electron executable is corrupt");
  return { stdout: "v42.3.0\n", stderr: "" };
}

async function installStagedPackageFixture(stageRoot, packageName, version, options = {}) {
  const installed = path.join(stageRoot, "node_modules", packageName);
  await mkdir(path.join(installed, "out", "main"), { recursive: true });
  await mkdir(path.join(installed, "bin"), { recursive: true });
  await mkdir(path.join(stageRoot, "node_modules", "electron"), { recursive: true });
  await writeFile(path.join(installed, "package.json"), JSON.stringify({ name: packageName, version }), "utf8");
  if (options.includeEntry !== false) {
    await writeFile(path.join(installed, "out", "main", "index.js"), "", "utf8");
  }
  await writeFile(path.join(installed, "bin", "agent-recall.cjs"), "", "utf8");
  await writeFile(
    path.join(stageRoot, "node_modules", "electron", "package.json"),
    JSON.stringify({ version: "42.3.0" }),
    "utf8",
  );
}

const require = createRequire(import.meta.url);
const mutableFsPromises = require("node:fs/promises");
const launcherSource = await readFile(new URL("../bin/agent-recall.cjs", import.meta.url), "utf8");
const updateClientSource = await readFile(new URL("../bin/update-client.cjs", import.meta.url), "utf8");
const {
  DEFAULT_NPM_REGISTRY,
  UPDATE_REQUEST_TIMEOUT_MS,
  acquireUpdateLock,
  checkForUpdate,
  compareVersions,
  currentVersion,
  ensureElectronRuntimeForLaunch,
  ensureInstalledElectron,
  electronRuntimeLockPath,
  formatUpdateError,
  formatManualUpdateFallback,
  formatUpdateNotice,
  globalCommandPath,
  installUpdate,
  downloadUpdatePackage,
  isElectronRuntimeReady,
  launchInstalledApp,
  manualInstallCommand,
  parseUpdateManifest,
  recoverInterruptedUpdate,
  showNativeUpdateFailure,
  skipUpdateVersion,
  snoozeUpdatePrompt,
  stageUpdate,
  stopRunningApp,
  waitForUpdateCompletion,
  updateLockPath,
} = require("../bin/update-client.cjs");

test("streams package bytes and reports monotonic download progress while staging", async () => {
  const bytes = Buffer.from("0123456789");
  const value = manifest();
  value.package.sha256 = createHash("sha256").update(bytes).digest("hex");
  const directory = await temporaryDirectory("agent-recall-update-stage-");
  const stageRoot = path.join(directory, "stage");
  const packagePath = path.join(directory, "live", "agent-recall");
  const binDirectory = path.join(directory, "Program Files", "nodejs");
  const nodePath = path.join(binDirectory, process.platform === "win32" ? "node.exe" : "node");
  const npmPath = path.join(binDirectory, process.platform === "win32" ? "npm.cmd" : "npm");
  await mkdir(binDirectory, { recursive: true });
  await writeFile(nodePath, "", "utf8");
  await writeFile(npmPath, "", "utf8");
  const progress = [];
  let npmInvocation = null;
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(bytes.subarray(0, 5));
      controller.enqueue(bytes.subarray(5));
      controller.close();
    },
  });

  const staged = await stageUpdate(value, {
    fetchImpl: async () => new Response(stream, {
      status: 200,
      headers: { "content-length": String(bytes.length) },
    }),
    stageRoot,
    packagePath,
    nodePath,
    statusPath: path.join(directory, "status.json"),
    execFileImpl: async (command, args, options) => {
      npmInvocation = { command, args, options };
      await installStagedPackageFixture(options.env.AGENT_RECALL_STAGE_ROOT, "agent-recall", value.version);
      return { stdout: "", stderr: "" };
    },
    ensureElectronImpl: async ({ packagePath: installed, runtimeSourcePath }) => {
      assert.equal(runtimeSourcePath, packagePath);
      assert.equal(
        JSON.parse(await readFile(path.join(installed, "node_modules", "electron", "package.json"), "utf8")).version,
        "42.3.0",
      );
    },
    onProgress: (event) => progress.push(event),
  });

  assert.equal(staged.stagedPackagePath, path.join(stageRoot, "node_modules", "agent-recall"));
  assert.equal(staged.livePackagePath, packagePath);
  assert.equal(npmInvocation.command, npmPath);
  assert.ok(!npmInvocation.options.shell);
  const npmPathKey = Object.keys(npmInvocation.options.env).find((key) => key.toLowerCase() === "path");
  assert.ok(npmPathKey);
  assert.equal(npmInvocation.options.env[npmPathKey].split(path.delimiter)[0], binDirectory);
  assert.deepEqual(
    progress.filter((event) => event.phase === "downloading").map((event) => event.percent),
    [50, 100],
  );
  assert.deepEqual(
    progress.map((event) => event.phase),
    ["downloading", "downloading", "verifying", "staging", "validating"],
  );
});

test("resolves the live V2 package without running npm root -g", async () => {
  const bytes = Buffer.from("synthetic update package");
  const value = manifest();
  value.package.sha256 = createHash("sha256").update(bytes).digest("hex");
  const directory = await temporaryDirectory("agent-recall-update-live-root-");
  const stageRoot = path.join(directory, "stage");
  const packagePath = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
  const npmCommand = path.join(directory, "missing", process.platform === "win32" ? "npm.cmd" : "npm");
  let installInvoked = false;

  const staged = await stageUpdate(value, {
    fetchImpl: async () => new Response(bytes, {
      status: 200,
      headers: { "content-length": String(bytes.length) },
    }),
    stageRoot,
    npmCommand,
    statusPath: path.join(directory, "status.json"),
    execFileImpl: async (command, _args, options) => {
      installInvoked = true;
      assert.equal(command, npmCommand);
      await installStagedPackageFixture(options.env.AGENT_RECALL_STAGE_ROOT, "agent-recall", value.version);
      return { stdout: "", stderr: "" };
    },
    ensureElectronImpl: async ({ runtimeSourcePath }) => {
      assert.equal(runtimeSourcePath, packagePath);
    },
  });

  assert.equal(installInvoked, true);
  assert.equal(staged.livePackagePath, packagePath);
});

test("formats a missing npm executable as an actionable update error", () => {
  assert.equal(
    formatUpdateError(Object.assign(new Error("spawn npm ENOENT"), { code: "ENOENT", path: "npm" })),
    "应用进程找不到 npm。请在终端中手动运行更新命令。",
  );
});

test("resolves the installed V2 launcher through npm next to the stable Node executable", async () => {
  const directory = await temporaryDirectory("agent-recall-update-global-command-");
  const binDirectory = path.join(directory, "Program Files", "nodejs");
  const nodePath = path.join(binDirectory, process.platform === "win32" ? "node.exe" : "node");
  const npmPath = path.join(binDirectory, process.platform === "win32" ? "npm.cmd" : "npm");
  const prefix = path.join(directory, "prefix");
  const inputPathKey = Object.keys(process.env).find((key) => key.toLowerCase() === "path") || "PATH";
  let npmInvocation = null;
  await mkdir(binDirectory, { recursive: true });
  await writeFile(nodePath, "", "utf8");
  await writeFile(npmPath, "", "utf8");

  const originalPath = process.env[inputPathKey];
  let command;
  process.env[inputPathKey] = "";
  try {
    command = globalCommandPath({
      env: {
        [inputPathKey]: "",
        AGENT_RECALL_NODE_PATH: nodePath,
        ELECTRON_RUN_AS_NODE: "1",
      },
      execFileSyncImpl: (executable, args, options) => {
        npmInvocation = { executable, args, options };
        return `${prefix}\n`;
      },
    });
  } finally {
    if (originalPath === undefined) delete process.env[inputPathKey];
    else process.env[inputPathKey] = originalPath;
  }

  assert.equal(npmInvocation.executable, npmPath);
  assert.deepEqual(npmInvocation.args, ["prefix", "-g"]);
  assert.ok(!npmInvocation.options.shell);
  assert.equal(npmInvocation.options.env[inputPathKey].split(path.delimiter)[0], binDirectory);
  assert.equal(npmInvocation.options.env.ELECTRON_RUN_AS_NODE, undefined);
  assert.equal(
    command,
    process.platform === "win32"
      ? path.join(prefix, "agent-recall.cmd")
      : path.join(prefix, "bin", "agent-recall"),
  );
});

test("allows enough time for a normal GitHub release check", () => {
  assert.equal(UPDATE_REQUEST_TIMEOUT_MS, 5_000);
});

async function versionFixture(prefix, { withGit = true, gitType = "dir", version = "0.1.0" } = {}) {
  const directory = await temporaryDirectory(prefix);
  await writeFile(path.join(directory, "package.json"), `${JSON.stringify({ version })}\n`, "utf8");
  if (withGit) {
    if (gitType === "dir") await mkdir(path.join(directory, ".git"), { recursive: true });
    else await writeFile(path.join(directory, ".git"), "gitdir: /elsewhere/.git/worktrees/x\n", "utf8");
  }
  return directory;
}

test("currentVersion prefers the git tag in a checkout when it is at least package.json", async () => {
  const directory = await versionFixture("agent-recall-version-tag-");
  const calls = [];
  const result = currentVersion({
    packageRoot: directory,
    execFileSyncImpl: (command, args) => {
      calls.push([command, ...args]);
      return "v2.0.2\n";
    },
  });
  assert.equal(result, "2.0.2");
  assert.deepEqual(calls, [["git", "describe", "--tags", "--abbrev=0", "--match", "v[0-9]*"]]);

  const cutoverDirectory = await versionFixture("agent-recall-version-cutover-", { version: "2.0.0" });
  const cutover = currentVersion({
    packageRoot: cutoverDirectory,
    execFileSyncImpl: () => "v0.62.2\n",
  });
  assert.equal(cutover, "2.0.0");
});

test("currentVersion falls back to package.json when there is no .git", async () => {
  const directory = await versionFixture("agent-recall-version-nogit-", { withGit: false });
  let gitRan = false;
  const result = currentVersion({
    packageRoot: directory,
    execFileSyncImpl: () => {
      gitRan = true;
      throw new Error("git must not run without a .git entry");
    },
  });
  assert.equal(result, "0.1.0");
  assert.equal(gitRan, false);
});

test("currentVersion falls back to package.json when git fails", async () => {
  const directory = await versionFixture("agent-recall-version-gitfail-");
  const result = currentVersion({
    packageRoot: directory,
    execFileSyncImpl: () => {
      throw new Error("fatal: no names found, cannot describe anything");
    },
  });
  assert.equal(result, "0.1.0");
});

test("currentVersion rejects a non-semver tag and falls back", async () => {
  const directory = await versionFixture("agent-recall-version-nonsemver-");
  assert.equal(
    currentVersion({ packageRoot: directory, execFileSyncImpl: () => "nightly-build\n" }),
    "0.1.0",
  );
  assert.equal(
    currentVersion({ packageRoot: directory, execFileSyncImpl: () => "v1.2\n" }),
    "0.1.0",
  );
});

test("currentVersion reads the tag when .git is a worktree file", async () => {
  const directory = await versionFixture("agent-recall-version-worktree-", { gitType: "file" });
  const result = currentVersion({
    packageRoot: directory,
    execFileSyncImpl: () => "v2.0.2\n",
  });
  assert.equal(result, "2.0.2");
});


function manifest(version = "2.1.0") {
  return {
    schemaVersion: 1,
    version,
    tag: `v${version}`,
    title: "自动更新",
    publishedAt: "2026-07-14T00:00:00.000Z",
    releaseUrl: `https://github.com/zszz3/AgentRecall/releases/tag/v${version}`,
    notes: { features: ["终端显示更新。"], fixes: ["修复重启失败。"] },
    package: {
      name: `agent-recall-${version}.tgz`,
      url: `https://github.com/zszz3/AgentRecall/releases/download/v${version}/agent-recall-${version}.tgz`,
      sha256: "a".repeat(64),
      checksumUrl: "",
    },
  };
}

test("compares stable application versions", () => {
  assert.equal(compareVersions("0.1.9", "0.2.0"), -1);
  assert.equal(compareVersions("0.2.0", "0.2.0"), 0);
  assert.equal(compareVersions("1.0.0", "0.9.9"), 1);
});

test("snoozes the terminal prompt for the same cached version", async () => {
  const value = manifest("2.1.0");
  const cacheDirectory = await temporaryDirectory("agent-session-update-snooze-");
  const cachePath = path.join(cacheDirectory, "update-check.json");
  const now = Date.now();
  let request = 0;
  const fetchImpl = async () => {
    request += 1;
    return request === 1
      ? new Response(JSON.stringify({ tag_name: "v2.1.0", draft: false, prerelease: false, assets: [{ name: "update.json", browser_download_url: "https://download.example/update.json" }] }), { status: 200 })
      : new Response(JSON.stringify(value), { status: 200 });
  };
  await checkForUpdate({ currentVersion: "2.0.0", cachePath, fetchImpl, force: true, now });
  await snoozeUpdatePrompt("2.1.0", { cachePath, now, durationMs: 60_000 });
  const cached = await checkForUpdate({ currentVersion: "2.0.0", cachePath, fetchImpl, now: now + 1 });
  assert.equal(cached.updateAvailable, true);
  assert.equal(cached.promptSnoozed, true);
});

test("skips the same update version until a newer version is released", async () => {
  const cacheDirectory = await temporaryDirectory("agent-session-update-skip-version-");
  const cachePath = path.join(cacheDirectory, "update-check.json");
  const firstManifest = manifest("2.1.0");
  const nextManifest = manifest("2.2.0");
  let value = firstManifest;
  const fetchImpl = async (url) => String(url).includes("api.github.com")
    ? new Response(JSON.stringify({ tag_name: `v${value.version}`, draft: false, prerelease: false, assets: [{ name: "update.json", browser_download_url: "https://download.example/update.json" }] }), { status: 200 })
    : new Response(JSON.stringify(value), { status: 200 });

  await checkForUpdate({ currentVersion: "2.0.0", cachePath, fetchImpl, force: true, now: 1 });
  await skipUpdateVersion("2.1.0", { cachePath });
  const skipped = await checkForUpdate({ currentVersion: "2.0.0", cachePath, fetchImpl, now: 2 });
  assert.equal(skipped.updateAvailable, true);
  assert.equal(skipped.updateSkipped, true);

  const forced = await checkForUpdate({ currentVersion: "2.0.0", cachePath, fetchImpl, force: true, now: 2 });
  assert.equal(forced.updateAvailable, true);
  assert.equal(forced.updateSkipped, false);

  value = nextManifest;
  const newer = await checkForUpdate({ currentVersion: "2.0.0", cachePath, fetchImpl, force: true, now: 3 });
  assert.equal(newer.updateAvailable, true);
  assert.equal(newer.updateSkipped, false);
  assert.equal(newer.manifest.version, "2.2.0");
});

test("rejects an update missing its main entry before Electron validation", async () => {
  const bytes = Buffer.from("entry-missing update package");
  const value = manifest();
  value.package.sha256 = createHash("sha256").update(bytes).digest("hex");
  const directory = await temporaryDirectory("agent-recall-update-missing-entry-");
  const stageRoot = path.join(directory, "stage");
  const packagePath = path.join(directory, "live", "agent-recall-v2");
  const statusPath = path.join(directory, "status.json");
  await mkdir(packagePath, { recursive: true });
  await writeFile(path.join(packagePath, "marker.txt"), "live package\n");

  await assert.rejects(
    stageUpdate(value, {
      fetchImpl: async () => new Response(bytes, { status: 200 }),
      stageRoot,
      packagePath,
      statusPath,
      execFileImpl: async (_command, _args, options) => {
        await installStagedPackageFixture(
          options.env.AGENT_RECALL_STAGE_ROOT,
          "agent-recall",
          value.version,
          { includeEntry: false },
        );
        return { stdout: "", stderr: "" };
      },
      ensureElectronImpl: async () => {
        assert.fail("Electron validation must not run when staged entry files are missing.");
      },
    }),
    /ENOENT/,
  );

  assert.equal(await readFile(path.join(packagePath, "marker.txt"), "utf8"), "live package\n");
  assert.equal(JSON.parse(await readFile(statusPath, "utf8")).status, "error");
});

test("refuses to install an update whose package checksum does not match", async () => {
  const value = manifest();
  const statusDirectory = await temporaryDirectory("agent-session-update-status-");
  await assert.rejects(
    installUpdate(value, {
      fetchImpl: async () => new Response("tampered package", { status: 200 }),
      statusPath: path.join(statusDirectory, "status.json"),
      packagePath: path.join(statusDirectory, "prefix", "lib", "node_modules", "agent-recall-v2"),
    }),
    /checksum mismatch/,
  );
});

test("rejects untrusted release package URLs", () => {
  const value = manifest();
  value.package.url = "https://example.com/update.tgz";
  assert.throws(() => parseUpdateManifest(value), /not trusted/);
});

test("accepts release package URLs from the renamed GitHub repository", () => {
  const value = manifest("2.5.0");
  value.releaseUrl = "https://github.com/zszz3/AgentRecall/releases/tag/v2.5.0";
  value.package.url = "https://github.com/zszz3/AgentRecall/releases/download/v2.5.0/agent-recall-2.5.0.tgz";
  assert.equal(parseUpdateManifest(value).package.url, value.package.url);
});

test("checks the latest GitHub release and parses its update manifest", async () => {
  const value = manifest("2.1.0");
  const requests = [];
  const cacheDirectory = await temporaryDirectory("agent-session-update-cache-");
  const fetchImpl = async (url) => {
    requests.push(String(url));
    if (requests.length === 1) {
      return new Response(JSON.stringify({
        tag_name: "v2.1.0",
        draft: false,
        prerelease: false,
        assets: [{ name: "update.json", browser_download_url: "https://download.example/update.json" }],
      }), {
        status: 200,
        headers: { etag: '"release-etag"' },
      });
    }
    return new Response(JSON.stringify(value), { status: 200 });
  };
  const result = await checkForUpdate({
    currentVersion: "2.0.0",
    cachePath: path.join(cacheDirectory, "update-check.json"),
    fetchImpl,
    force: true,
    now: 123,
  });
  assert.equal(result.updateAvailable, true);
  assert.equal(result.manifest.version, "2.1.0");
  assert.match(formatUpdateNotice(result), /新增功能：[\s\S]*Bug 修复：/);
  assert.equal(requests.length, 2);
  assert.equal(requests[0], "https://api.github.com/repos/zszz3/AgentRecall/releases/latest");
});

test("falls back to the Latest download manifest when the release API fails", async () => {
  const value = manifest("2.10.0");
  const requests = [];
  const cacheDirectory = await temporaryDirectory("agent-session-update-stable-fallback-");
  const fetchImpl = async (url) => {
    requests.push(String(url));
    if (String(url).includes("api.github.com")) {
      return new Response(JSON.stringify({ message: "API rate limit exceeded" }), { status: 403 });
    }
    return new Response(JSON.stringify(value), { status: 200 });
  };

  const result = await checkForUpdate({
    currentVersion: "2.0.0",
    cachePath: path.join(cacheDirectory, "update-check.json"),
    fetchImpl,
    force: true,
    now: 123,
  });

  assert.equal(result.updateAvailable, true);
  assert.equal(result.manifest.version, "2.10.0");
  assert.equal(result.error, null);
  assert.deepEqual(requests, [
    "https://api.github.com/repos/zszz3/AgentRecall/releases/latest",
    "https://github.com/zszz3/AgentRecall/releases/latest/download/update.json",
  ]);
});

test("falls back to published Git refs when the release API is rate limited", async () => {
  const value = manifest("2.10.0");
  const requests = [];
  const cacheDirectory = await temporaryDirectory("agent-session-update-refs-fallback-");
  const fetchImpl = async (url) => {
    requests.push(String(url));
    if (String(url).includes("api.github.com")) {
      return new Response(JSON.stringify({ message: "API rate limit exceeded" }), { status: 403 });
    }
    if (String(url).includes("/latest/download/")) return new Response("", { status: 404 });
    if (String(url).includes("info/refs?service=git-upload-pack")) {
      return new Response(
        [
          "001e# service=git-upload-pack\n0000",
          `${"a".repeat(40)} refs/tags/v2.9.0`,
          `${"b".repeat(40)} refs/tags/v0.40.0`,
          `${"c".repeat(40)} refs/tags/v2.10.0`,
          `${"d".repeat(40)} refs/tags/v2.11.0`,
        ].join("\n"),
        { status: 200, headers: { "content-type": "application/x-git-upload-pack-advertisement" } },
      );
    }
    if (String(url).includes("/v2.11.0/")) return new Response("", { status: 404 });
    return new Response(JSON.stringify(value), { status: 200 });
  };

  const result = await checkForUpdate({
    currentVersion: "2.0.0",
    cachePath: path.join(cacheDirectory, "update-check.json"),
    fetchImpl,
    force: true,
    now: 123,
  });

  assert.equal(result.updateAvailable, true);
  assert.equal(result.manifest.version, "2.10.0");
  assert.equal(result.error, null);
  assert.deepEqual(requests, [
    "https://api.github.com/repos/zszz3/AgentRecall/releases/latest",
    "https://github.com/zszz3/AgentRecall/releases/latest/download/update.json",
    "https://github.com/zszz3/AgentRecall.git/info/refs?service=git-upload-pack",
    "https://github.com/zszz3/AgentRecall/releases/download/v2.11.0/update.json",
    "https://github.com/zszz3/AgentRecall/releases/download/v2.10.0/update.json",
  ]);
});

test("keeps the original release error when every manifest fallback is missing", async () => {
  const cacheDirectory = await temporaryDirectory("agent-session-update-missing-fallback-");
  const fetchImpl = async (url) => {
    if (String(url).includes("api.github.com")) {
      return new Response(JSON.stringify({ message: "API rate limit exceeded" }), { status: 403 });
    }
    if (String(url).includes("info/refs?service=git-upload-pack")) {
      return new Response(`${"a".repeat(40)} refs/tags/v2.11.0\n`, { status: 200 });
    }
    return new Response("", { status: 404 });
  };

  const result = await checkForUpdate({
    currentVersion: "2.10.0",
    cachePath: path.join(cacheDirectory, "update-check.json"),
    fetchImpl,
    force: true,
    now: 123,
  });

  assert.equal(result.updateAvailable, false);
  assert.equal(result.error, "GitHub release check failed (403).");
});

test("keeps a cached manifest when the release API is unavailable", async () => {
  const value = manifest("2.1.0");
  const cacheDirectory = await temporaryDirectory("agent-session-update-fallback-");
  const cachePath = path.join(cacheDirectory, "update-check.json");
  await writeFile(cachePath, JSON.stringify({ checkedAt: 100, etag: '"old"', manifest: value }), "utf8");

  const result = await checkForUpdate({
    currentVersion: "2.0.0",
    cachePath,
    fetchImpl: async () => new Response(JSON.stringify({ message: "API rate limit exceeded" }), { status: 403 }),
    force: true,
    now: 123,
  });

  assert.equal(result.updateAvailable, true);
  assert.match(result.error, /GitHub release check failed \(403\)/);
  assert.equal(result.manifest.version, "2.1.0");
});

test("provides an actionable manual fallback when automatic installation fails", () => {
  assert.equal(
    manualInstallCommand(),
    "npm install -g https://github.com/zszz3/AgentRecall/releases/latest/download/agent-recall.tgz",
  );
  const message = formatManualUpdateFallback("2.1.0");
  assert.match(message, /自动更新未完成/);
  assert.match(message, /npm install -g https:\/\/github\.com\/zszz3\/AgentRecall\/releases\/latest\/download\/agent-recall\.tgz/);
  assert.match(message, /https:\/\/github\.com\/zszz3\/AgentRecall\/releases\/tag\/v2\.1\.0/);
});

test("falls back to the releases index when no version is known", () => {
  const message = formatManualUpdateFallback();
  assert.match(message, /npm install -g https:\/\/github\.com\/zszz3\/AgentRecall\/releases\/latest\/download\/agent-recall\.tgz/);
  assert.match(message, /https:\/\/github\.com\/zszz3\/AgentRecall\/releases$/m);
});

test("converts subprocess update failures into readable text", () => {
  assert.equal(formatUpdateError({ stderr: Buffer.from("npm 权限不足\n", "utf8") }), "npm 权限不足");
  const binaryOutput = formatUpdateError({ stderr: Buffer.from([0x45, 0x72, 0x72, 0x6f, 0x72, 0, 0xff, 0x0b]) });
  assert.match(binaryOutput, /^Error/);
  assert.doesNotMatch(binaryOutput, /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\ufffd]/);
});

test("shows a macOS-native fallback without requiring Electron", () => {
  const calls = [];
  const shown = showNativeUpdateFailure("Electron download failed", {
    version: "2.1.0",
    platform: "darwin",
    execFileSyncImpl: (command, args, options) => {
      calls.push({ command, args, options });
      return command === "osascript" ? "button returned:复制安装命令\n" : "";
    },
  });
  assert.equal(shown, true);
  assert.equal(calls[0].command, "osascript");
  assert.equal(calls[0].options.env.AGENT_RECALL_UPDATE_ERROR, "Electron download failed");
  assert.equal(calls[1].command, "pbcopy");
  assert.match(calls[1].options.input, /npm install -g .*agent-recall\.tgz/);
});

test("shows a Windows-native fallback without requiring Electron", () => {
  let invocation = null;
  const shown = showNativeUpdateFailure("npm install failed", {
    version: "2.1.0",
    platform: "win32",
    execFileSyncImpl: (command, args, options) => {
      invocation = { command, args, options };
      return "";
    },
  });
  assert.equal(shown, true);
  assert.equal(invocation.command, "powershell.exe");
  assert.ok(invocation.args.includes("-NonInteractive"));
  assert.match(invocation.args.at(-1), /Set-Clipboard/);
  assert.match(invocation.args.at(-1), /Start-Process/);
  assert.equal(invocation.options.env.AGENT_RECALL_UPDATE_ERROR, "npm install failed");
});

// The dialog offers "复制安装命令" unconditionally, so the command must be usable
// even when the failure happened before a target version was known.
test("still offers a usable install command when no version was determined", () => {
  let invocation = null;
  const shown = showNativeUpdateFailure("npm install failed", {
    platform: "win32",
    execFileSyncImpl: (command, args, options) => {
      invocation = { command, args, options };
      return "";
    },
  });
  assert.equal(shown, true);
  assert.equal(
    invocation.options.env.AGENT_RECALL_UPDATE_COMMAND,
    "npm install -g https://github.com/zszz3/AgentRecall/releases/latest/download/agent-recall.tgz",
  );
  assert.equal(invocation.options.env.AGENT_RECALL_UPDATE_RELEASE_URL, "https://github.com/zszz3/AgentRecall/releases");
});

test("reports a clear error when the GitHub release check times out", async () => {
  const cacheDirectory = await temporaryDirectory("agent-session-update-timeout-");
  const fetchImpl = async (_url, init) => new Promise((_resolve, reject) => {
    init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true });
  });
  const result = await checkForUpdate({
    currentVersion: "0.1.0",
    cachePath: path.join(cacheDirectory, "update-check.json"),
    fetchImpl,
    force: true,
    timeoutMs: 5,
  });
  assert.equal(result.updateAvailable, false);
  assert.equal(result.error, "The GitHub request timed out after 5 ms.");
});

test("serializes update installers with a recoverable process lock", async () => {
  const directory = await temporaryDirectory("agent-session-update-lock-");
  const lockPath = path.join(directory, "install.lock");
  const first = await acquireUpdateLock({ lockPath });
  await assert.rejects(acquireUpdateLock({ lockPath }), /另一个更新正在安装/);
  await first.release();
  const second = await acquireUpdateLock({ lockPath });
  await second.release();
});

test("uses one atomic lock for application updates and Electron runtime repair", () => {
  const homeDir = path.join(tmpdir(), "agent-session-common-lock");
  assert.equal(electronRuntimeLockPath(homeDir), updateLockPath(homeDir));
});

test("force-stops the installed application on Windows before replacing files", () => {
  assert.match(updateClientSource, /"taskkill", \["\/PID", String\(appPid\), "\/T", "\/F"\]/);
});

test("stops a running npm-installed app when the saved process state is missing", async () => {
  const directory = await temporaryDirectory("agent-session-update-stop-app-");
  const packagePath = path.join(directory, "prefix", "lib", "node_modules", "agent-recall-v2");
  const appEntry = path.join(packagePath, "out", "main", "index.js");
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  await new Promise((resolve, reject) => {
    child.once("spawn", resolve);
    child.once("error", reject);
  });
  try {
    const stopped = await stopRunningApp({
      processPath: path.join(directory, "missing-process.json"),
      packagePath,
      execFileImpl: async () => ({
        stdout: `  101 /usr/bin/unrelated\n  ${child.pid} /path/Electron ${appEntry}\n`,
        stderr: "",
      }),
      waitTimeoutMs: 5_000,
    });
    assert.equal(stopped, true);
    assert.throws(() => process.kill(child.pid, 0));
  } finally {
    if (!child.killed) child.kill("SIGKILL");
  }
});

test("waits for an active update lock before launching the application", async () => {
  const directory = await temporaryDirectory("agent-session-update-wait-");
  const lockPath = path.join(directory, "install.lock");
  const lock = await acquireUpdateLock({ lockPath });
  setTimeout(() => void lock.release(), 20);
  assert.equal(await waitForUpdateCompletion({ lockPath, currentPid: -1, pollMs: 5, timeoutMs: 1_000 }), true);
});

test("recovers the previous package after an interrupted staged promotion", async () => {
  const directory = await temporaryDirectory("agent-session-update-recovery-");
  const packageParent = path.join(directory, "node_modules");
  const packagePath = path.join(packageParent, "agent-recall-v2");
  const backupPath = path.join(packageParent, ".agent-recall-backup-test");
  const stageRoot = path.join(packageParent, ".agent-recall-stage-test");
  const statusPath = path.join(directory, "status.json");
  await mkdir(packagePath, { recursive: true });
  await mkdir(backupPath, { recursive: true });
  await mkdir(stageRoot, { recursive: true });
  await writeFile(path.join(packagePath, "marker.txt"), "partial update", "utf8");
  await writeFile(path.join(backupPath, "marker.txt"), "previous version", "utf8");
  await writeFile(statusPath, JSON.stringify({
    status: "installing",
    version: "0.2.0",
    recovery: { livePackagePath: packagePath, backupPath, stageRoot },
  }), "utf8");

  assert.equal(await recoverInterruptedUpdate({ packagePath, statusPath }), true);
  assert.equal(await readFile(path.join(packagePath, "marker.txt"), "utf8"), "previous version");
  assert.match(JSON.parse(await readFile(statusPath, "utf8")).error, /已恢复到更新前的版本/);
  await assert.rejects(readFile(path.join(backupPath, "marker.txt"), "utf8"), { code: "ENOENT" });
  await assert.rejects(readdir(stageRoot), { code: "ENOENT" });
});

test("installs through the public registry and records a completed status", async () => {
  const bytes = Buffer.from("verified update archive");
  const value = manifest();
  value.package.sha256 = createHash("sha256").update(bytes).digest("hex");
  const directory = await temporaryDirectory("agent-session-update-install-");
  const statusPath = path.join(directory, "status.json");
  const packagePath = path.join(directory, "prefix", "lib", "node_modules", "agent-recall-v2");
  await mkdir(packagePath, { recursive: true });
  const progress = [];
  let invocation = null;
  let electronChecked = false;
  await installUpdate(value, {
    fetchImpl: async () => new Response(bytes, { status: 200 }),
    statusPath,
    packagePath,
    onProgress: (event) => progress.push(event),
    execFileImpl: async (command, args, options) => {
      invocation = { command, args, options };
      await rm(packagePath, { recursive: true, force: true });
      await mkdir(packagePath, { recursive: true });
      await writeFile(
        path.join(packagePath, "package.json"),
        JSON.stringify({ name: "agent-recall", version: value.version }),
      );
      return { stdout: "", stderr: "" };
    },
    nodePath: "/stable/node",
    ensureElectronImpl: async ({ env, nodePath, runtimeSourcePath }) => {
      assert.equal(path.basename(runtimeSourcePath), "previous-package");
      electronChecked = true;
      assert.equal("ELECTRON_RUN_AS_NODE" in env, false);
      assert.equal(nodePath, "/stable/node");
    },
  });
  assert.equal(invocation.args[invocation.args.indexOf("--registry") + 1], DEFAULT_NPM_REGISTRY);
  assert.equal("ELECTRON_RUN_AS_NODE" in invocation.options.env, false);
  assert.equal(electronChecked, true);
  assert.deepEqual(progress.map((event) => event.phase), ["downloading", "verifying", "staging", "staging", "validating"]);
  assert.deepEqual(JSON.parse(await readFile(statusPath, "utf8")), {
    status: "installed",
    version: "2.1.0",
    updatedAt: JSON.parse(await readFile(statusPath, "utf8")).updatedAt,
    error: null,
  });
});

test("restores the previous global package when post-install validation fails", async () => {
  const bytes = Buffer.from("verified update archive");
  const value = manifest();
  value.package.sha256 = createHash("sha256").update(bytes).digest("hex");
  const directory = await temporaryDirectory("agent-session-update-package-rollback-");
  const packagePath = path.join(directory, "prefix", "lib", "node_modules", "agent-recall-v2");
  const statusPath = path.join(directory, "status.json");
  await mkdir(packagePath, { recursive: true });
  await writeFile(path.join(packagePath, "marker.txt"), "old package", "utf8");

  await assert.rejects(installUpdate(value, {
    fetchImpl: async () => new Response(bytes, { status: 200 }),
    packagePath,
    statusPath,
    execFileImpl: async () => {
      await rm(packagePath, { recursive: true, force: true });
      await mkdir(packagePath, { recursive: true });
      await writeFile(path.join(packagePath, "marker.txt"), "new package", "utf8");
      return { stdout: "", stderr: "" };
    },
    ensureElectronImpl: async () => {
      throw new Error("Electron 运行时安装失败：validation failed");
    },
  }), /Electron 运行时安装失败/);

  assert.equal(await readFile(path.join(packagePath, "marker.txt"), "utf8"), "old package");
  assert.equal(JSON.parse(await readFile(statusPath, "utf8")).status, "error");
});

test("repairs an incomplete Electron runtime before reporting update success", async () => {
  const packagePath = await temporaryDirectory("agent-session-electron-repair-");
  const electronPath = path.join(packagePath, "node_modules", "electron");
  const relativeExecutable = process.platform === "darwin"
    ? path.join("Electron.app", "Contents", "MacOS", "Electron")
    : process.platform === "win32"
      ? "electron.exe"
      : "electron";
  const relativeDefaultApp = process.platform === "darwin"
    ? path.join("Electron.app", "Contents", "Resources", "default_app.asar")
    : path.join("resources", "default_app.asar");
  await mkdir(electronPath, { recursive: true });
  await writeFile(path.join(electronPath, "package.json"), JSON.stringify({ version: "42.3.0" }));
  await writeFile(
    path.join(electronPath, "index.js"),
    `const path = require("node:path"); module.exports = path.join(__dirname, "dist", ${JSON.stringify(relativeExecutable)});\n`,
    "utf8",
  );
  await writeFile(
    path.join(electronPath, "install.js"),
    [
      'const fs = require("node:fs"); const path = require("node:path");',
      `const executable = path.join(__dirname, "dist", ${JSON.stringify(relativeExecutable)});`,
      `const defaultApp = path.join(__dirname, "dist", ${JSON.stringify(relativeDefaultApp)});`,
      'fs.mkdirSync(path.dirname(executable), { recursive: true }); fs.writeFileSync(executable, "#!/bin/sh\\necho v42.3.0\\n"); fs.chmodSync(executable, 0o755);',
      'fs.mkdirSync(path.dirname(defaultApp), { recursive: true }); fs.writeFileSync(defaultApp, "ok");',
      'fs.writeFileSync(path.join(__dirname, "dist", "version"), "42.3.0");',
      `fs.writeFileSync(path.join(__dirname, "path.txt"), ${JSON.stringify(relativeExecutable)});`,
    ].join(" "),
    "utf8",
  );

  await ensureInstalledElectron({ packagePath, timeoutMs: 5_000, execFileImpl: electronFixtureExec });
  assert.match(await readFile(path.join(electronPath, "dist", relativeExecutable), "utf8"), /v42\.3\.0/);
  assert.equal(isElectronRuntimeReady(packagePath), true);
});

test("uses Node mode only for Node probes when launched by Electron", async () => {
  const directory = await temporaryDirectory("agent-session-electron-node-mode-");
  const packagePath = path.join(directory, "agent-recall-v2");
  const electronPath = path.join(packagePath, "node_modules", "electron");
  const relativeExecutable = process.platform === "darwin"
    ? path.join("Electron.app", "Contents", "MacOS", "Electron")
    : process.platform === "win32"
      ? "electron.exe"
      : "electron";
  const relativeDefaultApp = process.platform === "darwin"
    ? path.join("Electron.app", "Contents", "Resources", "default_app.asar")
    : path.join("resources", "default_app.asar");
  await mkdir(path.join(electronPath, "dist", path.dirname(relativeExecutable)), { recursive: true });
  await mkdir(path.join(electronPath, "dist", path.dirname(relativeDefaultApp)), { recursive: true });
  await writeFile(
    path.join(electronPath, "index.js"),
    `module.exports = require("node:path").join(__dirname, "dist", ${JSON.stringify(relativeExecutable)});\n`,
    "utf8",
  );
  await writeFile(path.join(electronPath, "package.json"), JSON.stringify({ version: "42.3.0" }), "utf8");
  await writeFile(path.join(electronPath, "install.js"), "throw new Error('install script should not run');\n", "utf8");
  await writeFile(path.join(electronPath, "path.txt"), relativeExecutable, "utf8");
  await writeFile(path.join(electronPath, "dist", relativeExecutable), "v42.3.0", "utf8");
  await writeFile(path.join(electronPath, "dist", relativeDefaultApp), "ok", "utf8");
  await writeFile(path.join(electronPath, "dist", "version"), "42.3.0", "utf8");

  let invocation = null;
  Object.defineProperty(process.versions, "electron", { value: "42.3.0", configurable: true });
  try {
    await ensureInstalledElectron({
      packagePath,
      nodePath: process.execPath,
      env: { ELECTRON_RUN_AS_NODE: "1" },
      execFileImpl: async (command, args, options) => {
        invocation = { command, args, options };
        if (command === process.execPath) {
          assert.equal(options.env.ELECTRON_RUN_AS_NODE, "1");
          assert.equal(options.env.AGENT_RECALL_SKIP_LEGACY_ELECTRON_BRIDGE, "1");
          assert.equal(args[0], "-e");
          return { stdout: path.join(electronPath, "dist", relativeExecutable), stderr: "" };
        }
        assert.equal("ELECTRON_RUN_AS_NODE" in options.env, false);
        return { stdout: "v42.3.0\n", stderr: "" };
      },
    });
  } finally {
    delete process.versions.electron;
  }

  assert.ok(invocation);
});

test("uses a stable Node executable for Electron runtime checks after npm replaces Electron", async () => {
  const directory = await temporaryDirectory("agent-session-electron-stable-node-");
  const packagePath = path.join(directory, "agent-recall-v2");
  const electronPath = path.join(packagePath, "node_modules", "electron");
  const relativeExecutable = process.platform === "darwin"
    ? path.join("Electron.app", "Contents", "MacOS", "Electron")
    : process.platform === "win32"
      ? "electron.exe"
      : "electron";
  const relativeDefaultApp = process.platform === "darwin"
    ? path.join("Electron.app", "Contents", "Resources", "default_app.asar")
    : path.join("resources", "default_app.asar");
  await mkdir(path.join(electronPath, "dist", path.dirname(relativeExecutable)), { recursive: true });
  await mkdir(path.join(electronPath, "dist", path.dirname(relativeDefaultApp)), { recursive: true });
  await writeFile(
    path.join(electronPath, "index.js"),
    `module.exports = require("node:path").join(__dirname, "dist", ${JSON.stringify(relativeExecutable)});\n`,
    "utf8",
  );
  await writeFile(path.join(electronPath, "package.json"), JSON.stringify({ version: "42.3.0" }), "utf8");
  await writeFile(path.join(electronPath, "install.js"), "throw new Error('install script should not run');\n", "utf8");
  await writeFile(path.join(electronPath, "path.txt"), relativeExecutable, "utf8");
  await writeFile(path.join(electronPath, "dist", relativeExecutable), "ok", "utf8");
  await writeFile(path.join(electronPath, "dist", relativeDefaultApp), "ok", "utf8");
  await writeFile(path.join(electronPath, "dist", "version"), "42.3.0", "utf8");
  const stableNodePath = path.join(directory, "node");
  await writeFile(stableNodePath, "ok", "utf8");

  const commands = [];
  Object.defineProperty(process.versions, "electron", { value: "42.3.0", configurable: true });
  try {
    await ensureInstalledElectron({
      packagePath,
      nodePath: stableNodePath,
      env: { ELECTRON_RUN_AS_NODE: "1" },
      execFileImpl: async (command, args, options) => {
        commands.push({ command, args, options });
        if (command === stableNodePath) {
          return { stdout: path.join(electronPath, "dist", relativeExecutable), stderr: "" };
        }
        return { stdout: "v42.3.0\n", stderr: "" };
      },
    });
  } finally {
    delete process.versions.electron;
  }

  assert.deepEqual(commands.map((call) => call.command), [
    stableNodePath,
    path.join(electronPath, "dist", relativeExecutable),
  ]);
  assert.equal(commands[0].options.env.ELECTRON_RUN_AS_NODE, "1");
  assert.equal("ELECTRON_RUN_AS_NODE" in commands[1].options.env, false);
});

test("accepts a ready Electron runtime when the version probe has no output", async () => {
  const directory = await temporaryDirectory("agent-session-electron-blank-version-");
  const packagePath = path.join(directory, "agent-recall-v2");
  const electronPath = path.join(packagePath, "node_modules", "electron");
  const relativeExecutable = process.platform === "darwin"
    ? path.join("Electron.app", "Contents", "MacOS", "Electron")
    : process.platform === "win32"
      ? "electron.exe"
      : "electron";
  const relativeDefaultApp = process.platform === "darwin"
    ? path.join("Electron.app", "Contents", "Resources", "default_app.asar")
    : path.join("resources", "default_app.asar");
  await mkdir(path.join(electronPath, "dist", path.dirname(relativeExecutable)), { recursive: true });
  await mkdir(path.join(electronPath, "dist", path.dirname(relativeDefaultApp)), { recursive: true });
  await writeFile(
    path.join(electronPath, "index.js"),
    `module.exports = require("node:path").join(__dirname, "dist", ${JSON.stringify(relativeExecutable)});\n`,
    "utf8",
  );
  await writeFile(path.join(electronPath, "package.json"), JSON.stringify({ version: "42.3.0" }), "utf8");
  await writeFile(path.join(electronPath, "install.js"), 'throw new Error("install script should not run");\n', "utf8");
  await writeFile(path.join(electronPath, "path.txt"), relativeExecutable, "utf8");
  await writeFile(path.join(electronPath, "dist", relativeExecutable), "ok", "utf8");
  await writeFile(path.join(electronPath, "dist", relativeDefaultApp), "ok", "utf8");
  await writeFile(path.join(electronPath, "dist", "version"), "42.3.0", "utf8");

  const calls = [];
  await ensureInstalledElectron({
    packagePath,
    timeoutMs: 5_000,
    execFileImpl: async (command, args, options) => {
      calls.push({ command, args, options });
      if (command === process.execPath) {
        assert.equal(args[0], "-e");
        return { stdout: path.join(electronPath, "dist", relativeExecutable), stderr: "" };
      }
      return { stdout: "", stderr: "" };
    },
  });

  assert.equal(calls.some((call) => call.args[0] === path.join(electronPath, "install.js")), false);
  assert.equal(isElectronRuntimeReady(packagePath), true);
});

test("repairs a missing path.txt after install.js populates a complete runtime", async () => {
  const packagePath = await temporaryDirectory("agent-session-electron-missing-path-");
  const electronPath = path.join(packagePath, "node_modules", "electron");
  const relativeExecutable = process.platform === "darwin"
    ? path.join("Electron.app", "Contents", "MacOS", "Electron")
    : process.platform === "win32"
      ? "electron.exe"
      : "electron";
  const relativeDefaultApp = process.platform === "darwin"
    ? path.join("Electron.app", "Contents", "Resources", "default_app.asar")
    : path.join("resources", "default_app.asar");
  await mkdir(electronPath, { recursive: true });
  await writeFile(
    path.join(electronPath, "index.js"),
    `module.exports = require("node:path").join(__dirname, "dist", ${JSON.stringify(relativeExecutable)});\n`,
    "utf8",
  );
  await writeFile(path.join(electronPath, "package.json"), JSON.stringify({ version: "42.3.0" }), "utf8");
  await writeFile(
    path.join(electronPath, "install.js"),
    [
      'const fs = require("node:fs"); const path = require("node:path");',
      `const executable = path.join(__dirname, "dist", ${JSON.stringify(relativeExecutable)});`,
      `const defaultApp = path.join(__dirname, "dist", ${JSON.stringify(relativeDefaultApp)});`,
      'fs.mkdirSync(path.dirname(executable), { recursive: true }); fs.writeFileSync(executable, "#!/bin/sh\\necho v42.3.0\\n"); fs.chmodSync(executable, 0o755);',
      'fs.mkdirSync(path.dirname(defaultApp), { recursive: true }); fs.writeFileSync(defaultApp, "ok");',
      'fs.writeFileSync(path.join(__dirname, "dist", "version"), "42.3.0");',
    ].join(" "),
    "utf8",
  );

  await ensureInstalledElectron({ packagePath, timeoutMs: 5_000, execFileImpl: electronFixtureExec });
  assert.equal(await readFile(path.join(electronPath, "path.txt"), "utf8"), relativeExecutable);
  assert.equal(isElectronRuntimeReady(packagePath), true);
});

test("retries transient ENOTEMPTY failures while removing the previous Electron runtime", async () => {
  const packagePath = await temporaryDirectory("agent-session-electron-backup-cleanup-");
  const electronPath = path.join(packagePath, "node_modules", "electron");
  const relativeExecutable = process.platform === "darwin"
    ? path.join("Electron.app", "Contents", "MacOS", "Electron")
    : process.platform === "win32"
      ? "electron.exe"
      : "electron";
  const relativeDefaultApp = process.platform === "darwin"
    ? path.join("Electron.app", "Contents", "Resources", "default_app.asar")
    : path.join("resources", "default_app.asar");
  await mkdir(path.join(electronPath, "dist", path.dirname(relativeExecutable)), { recursive: true });
  await mkdir(path.join(electronPath, "dist", path.dirname(relativeDefaultApp)), { recursive: true });
  await writeFile(
    path.join(electronPath, "index.js"),
    `module.exports = require("node:path").join(__dirname, "dist", ${JSON.stringify(relativeExecutable)});\n`,
    "utf8",
  );
  await writeFile(path.join(electronPath, "package.json"), JSON.stringify({ version: "42.3.0" }), "utf8");
  await writeFile(path.join(electronPath, "path.txt"), relativeExecutable, "utf8");
  await writeFile(path.join(electronPath, "dist", relativeExecutable), "corrupt-runtime", "utf8");
  await writeFile(path.join(electronPath, "dist", relativeDefaultApp), "old-default", "utf8");
  await writeFile(path.join(electronPath, "dist", "version"), "42.3.0", "utf8");
  await writeFile(
    path.join(electronPath, "install.js"),
    [
      'const fs = require("node:fs"); const path = require("node:path");',
      `const executable = path.join(__dirname, "dist", ${JSON.stringify(relativeExecutable)});`,
      `const defaultApp = path.join(__dirname, "dist", ${JSON.stringify(relativeDefaultApp)});`,
      'fs.mkdirSync(path.dirname(executable), { recursive: true }); fs.writeFileSync(executable, "#!/bin/sh\\necho v42.3.0\\n"); fs.chmodSync(executable, 0o755);',
      'fs.mkdirSync(path.dirname(defaultApp), { recursive: true }); fs.writeFileSync(defaultApp, "ok");',
      'fs.writeFileSync(path.join(__dirname, "dist", "version"), "42.3.0");',
      `fs.writeFileSync(path.join(__dirname, "path.txt"), ${JSON.stringify(relativeExecutable)});`,
    ].join(" "),
    "utf8",
  );

  const originalRm = mutableFsPromises.rm;
  let backupRemovalAttempts = 0;
  let installRuns = 0;
  mutableFsPromises.rm = async (target, options) => {
    if (String(target).includes(".agent-recall-electron-cleanup-")) {
      backupRemovalAttempts += 1;
      if (backupRemovalAttempts <= 2) {
        const error = new Error("directory not empty");
        error.code = "ENOTEMPTY";
        throw error;
      }
    }
    return originalRm(target, options);
  };
  try {
    await ensureInstalledElectron({
      packagePath,
      timeoutMs: 5_000,
      findCachedArchiveImpl: async () => null,
      execFileImpl: async (command, args, options) => {
        if (command === process.execPath && args[0] === path.join(electronPath, "install.js")) {
          installRuns += 1;
        }
        return electronFixtureExec(command, args, options);
      },
    });
  } finally {
    mutableFsPromises.rm = originalRm;
  }

  assert.equal(backupRemovalAttempts, 3);
  assert.equal(installRuns, 1);
  assert.equal(isElectronRuntimeReady(packagePath), true);
});

test("keeps a validated Electron repair when backup cleanup stays blocked", async () => {
  const directory = await temporaryDirectory("agent-session-electron-blocked-backup-cleanup-");
  const packagePath = path.join(directory, "agent-recall-v2");
  const electronPath = path.join(packagePath, "node_modules", "electron");
  const relativeExecutable = process.platform === "darwin"
    ? path.join("Electron.app", "Contents", "MacOS", "Electron")
    : process.platform === "win32"
      ? "electron.exe"
      : "electron";
  const relativeDefaultApp = process.platform === "darwin"
    ? path.join("Electron.app", "Contents", "Resources", "default_app.asar")
    : path.join("resources", "default_app.asar");
  await mkdir(path.join(electronPath, "dist", path.dirname(relativeExecutable)), { recursive: true });
  await mkdir(path.join(electronPath, "dist", path.dirname(relativeDefaultApp)), { recursive: true });
  await writeFile(
    path.join(electronPath, "index.js"),
    `module.exports = require("node:path").join(__dirname, "dist", ${JSON.stringify(relativeExecutable)});\n`,
    "utf8",
  );
  await writeFile(path.join(electronPath, "package.json"), JSON.stringify({ version: "42.3.0" }), "utf8");
  await writeFile(path.join(electronPath, "path.txt"), relativeExecutable, "utf8");
  await writeFile(path.join(electronPath, "dist", relativeExecutable), "corrupt-runtime", "utf8");
  await writeFile(path.join(electronPath, "dist", relativeDefaultApp), "old-default", "utf8");
  await writeFile(path.join(electronPath, "dist", "version"), "42.3.0", "utf8");
  await writeFile(
    path.join(electronPath, "install.js"),
    [
      'const fs = require("node:fs"); const path = require("node:path");',
      `const executable = path.join(__dirname, "dist", ${JSON.stringify(relativeExecutable)});`,
      `const defaultApp = path.join(__dirname, "dist", ${JSON.stringify(relativeDefaultApp)});`,
      'fs.mkdirSync(path.dirname(executable), { recursive: true }); fs.writeFileSync(executable, "#!/bin/sh\\necho v42.3.0\\n"); fs.chmodSync(executable, 0o755);',
      'fs.mkdirSync(path.dirname(defaultApp), { recursive: true }); fs.writeFileSync(defaultApp, "ok");',
      'fs.writeFileSync(path.join(__dirname, "dist", "version"), "42.3.0");',
      `fs.writeFileSync(path.join(__dirname, "path.txt"), ${JSON.stringify(relativeExecutable)});`,
    ].join(" "),
    "utf8",
  );

  const originalRm = mutableFsPromises.rm;
  mutableFsPromises.rm = async (target, options) => {
    const value = String(target);
    if (
      (value.includes(".agent-recall-dist-") && value.endsWith(".backup"))
      || value.includes(".agent-recall-electron-cleanup-")
    ) {
      const error = new Error("directory not empty");
      error.code = "ENOTEMPTY";
      throw error;
    }
    return originalRm(target, options);
  };
  try {
    await ensureInstalledElectron({
      packagePath,
      timeoutMs: 5_000,
      findCachedArchiveImpl: async () => null,
      execFileImpl: electronFixtureExec,
    });
  } finally {
    mutableFsPromises.rm = originalRm;
  }

  assert.equal(isElectronRuntimeReady(packagePath), true);
  assert.deepEqual(
    (await readdir(electronPath)).filter((name) => name.endsWith(".backup")),
    [],
  );
});

test("restores Electron runtime files from a cached archive when install.js leaves dist incomplete", async () => {
  const packagePath = await temporaryDirectory("agent-session-electron-cache-repair-");
  const electronPath = path.join(packagePath, "node_modules", "electron");
  const relativeExecutable = process.platform === "darwin"
    ? path.join("Electron.app", "Contents", "MacOS", "Electron")
    : process.platform === "win32"
      ? "electron.exe"
      : "electron";
  const relativeDefaultApp = process.platform === "darwin"
    ? path.join("Electron.app", "Contents", "Resources", "default_app.asar")
    : path.join("resources", "default_app.asar");
  const archivePath = path.join(packagePath, "electron-cache.zip");
  await mkdir(electronPath, { recursive: true });
  await writeFile(
    path.join(electronPath, "index.js"),
    `module.exports = require("node:path").join(__dirname, "dist", ${JSON.stringify(relativeExecutable)});\n`,
    "utf8",
  );
  await writeFile(path.join(electronPath, "package.json"), JSON.stringify({ version: "42.3.0" }), "utf8");
  await writeFile(
    path.join(electronPath, "install.js"),
    'const fs = require("node:fs"); const path = require("node:path"); fs.mkdirSync(path.join(__dirname, "dist"), { recursive: true }); fs.writeFileSync(path.join(__dirname, "dist", "version"), "42.3.0");\n',
    "utf8",
  );
  await writeFile(archivePath, "fake-archive", "utf8");

  let extracted = false;
  await ensureInstalledElectron({
    packagePath,
    timeoutMs: 5_000,
    execFileImpl: electronFixtureExec,
    findCachedArchiveImpl: async () => archivePath,
    extractArchiveImpl: async ({ archivePath: actualArchivePath, distPath }) => {
      extracted = true;
      assert.equal(actualArchivePath, archivePath);
      await mkdir(path.join(distPath, path.dirname(relativeExecutable)), { recursive: true });
      await mkdir(path.join(distPath, path.dirname(relativeDefaultApp)), { recursive: true });
      await writeFile(path.join(distPath, relativeExecutable), "#!/bin/sh\necho v42.3.0\n", "utf8");
      await writeFile(path.join(distPath, relativeDefaultApp), "ok", "utf8");
      await writeFile(path.join(distPath, "version"), "42.3.0", "utf8");
    },
  });

  assert.equal(extracted, true);
  assert.equal(await readFile(path.join(electronPath, "path.txt"), "utf8"), relativeExecutable);
  assert.equal(isElectronRuntimeReady(packagePath), true);
});

test("copies a same-version live Electron runtime before install.js or cache extract", async () => {
  const directory = await temporaryDirectory("agent-session-electron-runtime-source-");
  const packagePath = path.join(directory, "staged", "agent-recall-v2");
  const runtimeSourcePath = path.join(directory, "live", "agent-recall-v2");
  const relativeExecutable = process.platform === "darwin"
    ? path.join("Electron.app", "Contents", "MacOS", "Electron")
    : process.platform === "win32"
      ? "electron.exe"
      : "electron";
  const relativeDefaultApp = process.platform === "darwin"
    ? path.join("Electron.app", "Contents", "Resources", "default_app.asar")
    : path.join("resources", "default_app.asar");

  async function writeElectronPackage(root, { ready }) {
    const electronPath = path.join(root, "node_modules", "electron");
    await mkdir(path.join(electronPath, "dist", path.dirname(relativeExecutable)), { recursive: true });
    await mkdir(path.join(electronPath, "dist", path.dirname(relativeDefaultApp)), { recursive: true });
    await writeFile(
      path.join(electronPath, "index.js"),
      `module.exports = require("node:path").join(__dirname, "dist", ${JSON.stringify(relativeExecutable)});\n`,
      "utf8",
    );
    await writeFile(path.join(electronPath, "package.json"), JSON.stringify({ version: "42.3.0" }), "utf8");
    await writeFile(path.join(electronPath, "install.js"), 'throw new Error("install script should not run");\n', "utf8");
    if (ready) {
      await writeFile(path.join(electronPath, "path.txt"), relativeExecutable, "utf8");
      await writeFile(path.join(electronPath, "dist", relativeExecutable), "#!/bin/sh\necho v42.3.0\n", "utf8");
      await writeFile(path.join(electronPath, "dist", relativeDefaultApp), "live-default-app", "utf8");
      await writeFile(path.join(electronPath, "dist", "version"), "42.3.0", "utf8");
    }
  }

  await writeElectronPackage(packagePath, { ready: false });
  await writeElectronPackage(runtimeSourcePath, { ready: true });

  let installScriptRuns = 0;
  let extractRuns = 0;
  await ensureInstalledElectron({
    packagePath,
    runtimeSourcePath,
    timeoutMs: 5_000,
    findCachedArchiveImpl: async () => {
      throw new Error("cache lookup should not run");
    },
    extractArchiveImpl: async () => {
      extractRuns += 1;
    },
    execFileImpl: async (command, args, options) => {
      if (command === process.execPath && args[0]?.endsWith(`${path.sep}install.js`)) {
        installScriptRuns += 1;
      }
      return electronFixtureExec(command, args, options);
    },
  });

  assert.equal(installScriptRuns, 0);
  assert.equal(extractRuns, 0);
  assert.equal(
    await readFile(path.join(packagePath, "node_modules", "electron", "dist", relativeDefaultApp), "utf8"),
    "live-default-app",
  );
  assert.equal(isElectronRuntimeReady(packagePath), true);
});

test("extracts cached Electron archives through a Node subprocess", async () => {
  const packagePath = await temporaryDirectory("agent-session-electron-subprocess-extract-");
  const electronPath = path.join(packagePath, "node_modules", "electron");
  const extractorPath = path.join(packagePath, "node_modules", "@electron-internal", "extract-zip");
  const relativeExecutable = process.platform === "darwin"
    ? path.join("Electron.app", "Contents", "MacOS", "Electron")
    : process.platform === "win32"
      ? "electron.exe"
      : "electron";
  const relativeDefaultApp = process.platform === "darwin"
    ? path.join("Electron.app", "Contents", "Resources", "default_app.asar")
    : path.join("resources", "default_app.asar");
  const archivePath = path.join(packagePath, "electron-cache.zip");
  await mkdir(electronPath, { recursive: true });
  await writeFile(
    path.join(electronPath, "index.js"),
    `module.exports = require("node:path").join(__dirname, "dist", ${JSON.stringify(relativeExecutable)});\n`,
    "utf8",
  );
  await writeFile(path.join(electronPath, "package.json"), JSON.stringify({ version: "42.3.0" }), "utf8");
  await writeFile(
    path.join(electronPath, "install.js"),
    'const fs = require("node:fs"); const path = require("node:path"); fs.mkdirSync(path.join(__dirname, "dist"), { recursive: true }); fs.writeFileSync(path.join(__dirname, "dist", "version"), "42.3.0");\n',
    "utf8",
  );
  await mkdir(extractorPath, { recursive: true });
  await writeFile(
    path.join(extractorPath, "package.json"),
    JSON.stringify({ name: "@electron-internal/extract-zip", version: "1.0.5", main: "index.cjs" }),
    "utf8",
  );
  await writeFile(
    path.join(extractorPath, "index.cjs"),
    [
      'const fs = require("node:fs/promises"); const path = require("node:path");',
      "exports.extract = async (_archivePath, { dir }) => {",
      `  const executable = path.join(dir, ${JSON.stringify(relativeExecutable)});`,
      `  const defaultApp = path.join(dir, ${JSON.stringify(relativeDefaultApp)});`,
      '  await fs.mkdir(path.dirname(executable), { recursive: true });',
      '  await fs.mkdir(path.dirname(defaultApp), { recursive: true });',
      '  await fs.writeFile(executable, "#!/bin/sh\\necho v42.3.0\\n", { mode: 0o755 });',
      '  await fs.writeFile(defaultApp, "ok");',
      '  await fs.writeFile(path.join(dir, "version"), "42.3.0");',
      "};",
    ].join("\n"),
    "utf8",
  );
  await writeFile(archivePath, "fake-archive", "utf8");

  const extractCommands = [];
  await ensureInstalledElectron({
    packagePath,
    timeoutMs: 5_000,
    findCachedArchiveImpl: async () => archivePath,
    execFileImpl: async (command, args, options) => {
      if (command === process.execPath && args[0] === "-e" && String(args[1] || "").includes("@electron-internal/extract-zip")) {
        extractCommands.push({ command, args, options });
        return execFileAsync(command, args, options);
      }
      return electronFixtureExec(command, args, options);
    },
  });

  assert.equal(extractCommands.length, 1);
  assert.match(extractCommands[0].args[1], /createRequire/);
  assert.match(extractCommands[0].args[1], /@electron-internal\/extract-zip/);
  assert.equal(extractCommands[0].options.timeout, 5_000);
  assert.equal(await readFile(path.join(electronPath, "path.txt"), "utf8"), relativeExecutable);
  assert.equal(isElectronRuntimeReady(packagePath), true);
});

test("switches to the Electron mirror after one bounded primary download attempt", async () => {
  const packagePath = await temporaryDirectory("agent-session-electron-force-download-");
  const electronPath = path.join(packagePath, "node_modules", "electron");
  const relativeExecutable = process.platform === "darwin"
    ? path.join("Electron.app", "Contents", "MacOS", "Electron")
    : process.platform === "win32"
      ? "electron.exe"
      : "electron";
  const relativeDefaultApp = process.platform === "darwin"
    ? path.join("Electron.app", "Contents", "Resources", "default_app.asar")
    : path.join("resources", "default_app.asar");
  await mkdir(electronPath, { recursive: true });
  await writeFile(
    path.join(electronPath, "index.js"),
    `module.exports = require("node:path").join(__dirname, "dist", ${JSON.stringify(relativeExecutable)});\n`,
    "utf8",
  );
  await writeFile(path.join(electronPath, "package.json"), JSON.stringify({ version: "42.3.0" }), "utf8");
  await writeFile(
    path.join(electronPath, "install.js"),
    [
      'const fs = require("node:fs"); const path = require("node:path");',
      'fs.rmSync(path.join(__dirname, "dist"), { recursive: true, force: true });',
      'fs.mkdirSync(path.join(__dirname, "dist"), { recursive: true });',
      'if (process.env.force_no_cache === "true" && process.env.ELECTRON_MIRROR === "https://npmmirror.com/mirrors/electron/" && process.env.ELECTRON_CUSTOM_DIR === "{{ version }}") {',
      `  const executable = path.join(__dirname, "dist", ${JSON.stringify(relativeExecutable)});`,
      `  const defaultApp = path.join(__dirname, "dist", ${JSON.stringify(relativeDefaultApp)});`,
      '  fs.mkdirSync(path.dirname(executable), { recursive: true }); fs.writeFileSync(executable, "#!/bin/sh\\necho v42.3.0\\n"); fs.chmodSync(executable, 0o755);',
      '  fs.mkdirSync(path.dirname(defaultApp), { recursive: true }); fs.writeFileSync(defaultApp, "ok");',
      '  fs.writeFileSync(path.join(__dirname, "dist", "version"), "42.3.0");',
      '} else {',
      '  fs.writeFileSync(path.join(__dirname, "dist", "version"), "42.3.0");',
      '}',
    ].join(" "),
    "utf8",
  );

  const installRuns = [];
  await ensureInstalledElectron({
    packagePath,
    timeoutMs: 120_000,
    env: { force_no_cache: "", ELECTRON_MIRROR: "", ELECTRON_CUSTOM_DIR: "" },
    findCachedArchiveImpl: async () => null,
    execFileImpl: async (command, args, options) => {
      if (command === process.execPath && args[0] === path.join(electronPath, "install.js")) {
        installRuns.push({
          timeout: options.timeout,
          forceNoCache: options.env.force_no_cache || "",
          mirror: options.env.ELECTRON_MIRROR || "",
          customDir: options.env.ELECTRON_CUSTOM_DIR || "",
        });
      }
      return electronFixtureExec(command, args, options);
    },
  });

  assert.deepEqual(installRuns, [
    { timeout: 60_000, forceNoCache: "", mirror: "", customDir: "" },
    {
      timeout: 120_000,
      forceNoCache: "true",
      mirror: "https://npmmirror.com/mirrors/electron/",
      customDir: "{{ version }}",
    },
  ]);
  assert.equal(await readFile(path.join(electronPath, "path.txt"), "utf8"), relativeExecutable);
  assert.equal(isElectronRuntimeReady(packagePath), true);
});

test("restores the previous Electron runtime when repair fails", async () => {
  const packagePath = await temporaryDirectory("agent-session-electron-rollback-");
  const electronPath = path.join(packagePath, "node_modules", "electron");
  const relativeExecutable = process.platform === "darwin" ? path.join("Electron.app", "Contents", "MacOS", "Electron") : process.platform === "win32" ? "electron.exe" : "electron";
  const defaultApp = process.platform === "darwin" ? path.join("Electron.app", "Contents", "Resources", "default_app.asar") : path.join("resources", "default_app.asar");
  await mkdir(path.join(electronPath, "dist", path.dirname(relativeExecutable)), { recursive: true });
  await mkdir(path.join(electronPath, "dist", path.dirname(defaultApp)), { recursive: true });
  await writeFile(path.join(electronPath, "index.js"), `module.exports = require("node:path").join(__dirname, "dist", ${JSON.stringify(relativeExecutable)});\n`);
  await writeFile(path.join(electronPath, "package.json"), JSON.stringify({ version: "42.3.0" }));
  await writeFile(path.join(electronPath, "path.txt"), relativeExecutable);
  await writeFile(path.join(electronPath, "dist", "version"), "42.3.0");
  await writeFile(path.join(electronPath, "dist", defaultApp), "old-default");
  await writeFile(path.join(electronPath, "dist", relativeExecutable), "corrupt-old-runtime");
  await writeFile(path.join(electronPath, "install.js"), 'throw new Error("download failed");\n');

  await assert.rejects(ensureInstalledElectron({ packagePath, timeoutMs: 5_000, execFileImpl: electronFixtureExec }), /download failed/);
  assert.equal(await readFile(path.join(electronPath, "dist", relativeExecutable), "utf8"), "corrupt-old-runtime");
  assert.equal(await readFile(path.join(electronPath, "path.txt"), "utf8"), relativeExecutable);
});

test("accepts the restored Electron runtime when a repair fails after a transient probe error", async () => {
  const packagePath = await temporaryDirectory("agent-session-electron-restored-runtime-");
  const electronPath = path.join(packagePath, "node_modules", "electron");
  const relativeExecutable = process.platform === "darwin" ? path.join("Electron.app", "Contents", "MacOS", "Electron") : process.platform === "win32" ? "electron.exe" : "electron";
  const defaultApp = process.platform === "darwin" ? path.join("Electron.app", "Contents", "Resources", "default_app.asar") : path.join("resources", "default_app.asar");
  await mkdir(path.join(electronPath, "dist", path.dirname(relativeExecutable)), { recursive: true });
  await mkdir(path.join(electronPath, "dist", path.dirname(defaultApp)), { recursive: true });
  await writeFile(path.join(electronPath, "index.js"), `module.exports = require("node:path").join(__dirname, "dist", ${JSON.stringify(relativeExecutable)});\n`);
  await writeFile(path.join(electronPath, "package.json"), JSON.stringify({ version: "42.3.0" }));
  await writeFile(path.join(electronPath, "path.txt"), relativeExecutable);
  await writeFile(path.join(electronPath, "dist", "version"), "42.3.0");
  await writeFile(path.join(electronPath, "dist", defaultApp), "ready-default");
  await writeFile(path.join(electronPath, "dist", relativeExecutable), "ready-runtime");
  await writeFile(path.join(electronPath, "install.js"), 'throw new Error("download failed");\n');

  let versionProbeCount = 0;
  await ensureInstalledElectron({
    packagePath,
    timeoutMs: 5_000,
    execFileImpl: async (command, args) => {
      if (command === process.execPath && args[0] === "-e") {
        return { stdout: path.join(electronPath, "dist", relativeExecutable), stderr: "" };
      }
      if (command === process.execPath && args[0] === path.join(electronPath, "install.js")) {
        throw new Error("download failed");
      }
      if (command === path.join(electronPath, "dist", relativeExecutable)) {
        versionProbeCount += 1;
        if (versionProbeCount === 1) throw new Error("transient probe failure");
        return { stdout: "", stderr: "" };
      }
      throw new Error(`unexpected command: ${command}`);
    },
  });

  assert.equal(versionProbeCount, 2);
  assert.equal(await readFile(path.join(electronPath, "path.txt"), "utf8"), relativeExecutable);
  assert.equal(isElectronRuntimeReady(packagePath), true);
});

test("serializes concurrent first-launch Electron preparation", async () => {
  const directory = await temporaryDirectory("agent-session-electron-lock-");
  const lockPath = path.join(directory, "electron.lock");
  let active = 0;
  let maxActive = 0;
  const ensureElectronImpl = async () => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    await new Promise((resolve) => setTimeout(resolve, 20));
    active -= 1;
  };
  await Promise.all([
    ensureElectronRuntimeForLaunch({ lockPath, packagePath: directory, ensureElectronImpl, pollMs: 5, timeoutMs: 1_000, currentPid: -1 }),
    ensureElectronRuntimeForLaunch({ lockPath, packagePath: directory, ensureElectronImpl, pollMs: 5, timeoutMs: 1_000, currentPid: -1 }),
  ]);
  assert.equal(maxActive, 1);
});

test("relaunches without Electron's Node-mode environment", () => {
  let launchOptions = null;
  launchInstalledApp({
    command: "/tmp/agent-recall",
    env: { ELECTRON_RUN_AS_NODE: "1" },
    spawnImpl: (_command, _args, options) => {
      launchOptions = options;
      return { unref() {} };
    },
  });
  assert.equal("ELECTRON_RUN_AS_NODE" in launchOptions.env, false);
  assert.equal(launchOptions.env.AGENT_RECALL_NO_UPDATE_CHECK, "1");
});

test("keeps the terminal attached until the updater reports an exit status", async () => {
  const launcher = await readFile(new URL("../bin/agent-recall.cjs", import.meta.url), "utf8");
  assert.match(launcher, /child\.once\("exit"/);
  assert.doesNotMatch(launcher, /detached:\s*true,\s*stdio:\s*"inherit"/);
  assert.doesNotMatch(launcher, /"--wait-pid",\s*String\(process\.pid\)/);
  assert.match(launcher, /delete environment\.ELECTRON_RUN_AS_NODE/);
  assert.match(launcher, /waitForUpdateCompletion/);
  assert.match(launcher, /waitForProcessExit\(waitPid, 30_000\)/);
  assert.match(launcher, /ensureElectronRuntimeForLaunch/);
});

test("pins the Electron runtime used by CI and global installs", async () => {
  const packageJson = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(packageJson.dependencies.electron, "42.9.2");
  const electronRequire = createRequire(require.resolve("electron/package.json"));
  assert.equal(typeof electronRequire("@electron-internal/extract-zip").extract, "function");
});

for (const ignoreRange of [false, true]) test(`recovers a stalled package body when Range is ${ignoreRange ? "ignored" : "supported"}`, async () => {
  const directory = await temporaryDirectory("agent-recall-download-resume-");
  const bytes = Buffer.from("verified archive after an interrupted transfer");
  const value = manifest();
  value.package.sha256 = createHash("sha256").update(bytes).digest("hex");
  const ranges = [];
  const server = createServer((req, res) => {
    ranges.push(req.headers.range);
    if (ranges.length === 1) {
      res.writeHead(200, { "content-length": bytes.length });
      res.write(bytes.subarray(0, 8));
      return;
    }
    if (ignoreRange) {
      res.writeHead(200, { "content-length": bytes.length });
      res.end(bytes);
      return;
    }
    const offset = Number(req.headers.range?.match(/bytes=(\d+)-/)?.[1]);
    res.writeHead(206, {
      "content-length": bytes.length - offset,
      "content-range": `bytes ${offset}-${bytes.length - 1}/${bytes.length}`,
    });
    res.end(bytes.subarray(offset));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  value.package.url = `http://127.0.0.1:${server.address().port}/archive.tgz`;
  const guard = new AbortController();
  const guardTimer = setTimeout(() => guard.abort(), 800);
  try {
    const archivePath = path.join(directory, "archive.tgz");
    await downloadUpdatePackage(value, archivePath, {
      fetchImpl: (url, init) => fetch(url, { ...init, signal: AbortSignal.any([init.signal, guard.signal]) }),
      downloadIdleTimeoutMs: 30,
      retryDelayMs: 1,
    });
    assert.deepEqual(ranges, [undefined, "bytes=8-"]);
    assert.deepEqual(await readFile(archivePath), bytes);
  } finally {
    clearTimeout(guardTimer);
    guard.abort();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("bounds an indefinitely stalled download and closes its connection", async () => {
  const directory = await temporaryDirectory("agent-recall-download-idle-");
  const server = createServer((_req, res) => {
    res.writeHead(200);
    res.write("partial");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const value = manifest();
  value.package.url = `http://127.0.0.1:${server.address().port}/archive.tgz`;
  const guard = new AbortController();
  const guardTimer = setTimeout(() => guard.abort(), 500);
  try {
    await assert.rejects(downloadUpdatePackage(value, path.join(directory, "archive.tgz"), {
      fetchImpl: (url, init) => fetch(url, { ...init, signal: AbortSignal.any([init.signal, guard.signal]) }),
      downloadIdleTimeoutMs: 20,
      downloadAttempts: 1,
    }), /下载.*超时/);
  } finally {
    clearTimeout(guardTimer);
    guard.abort();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});


test("validates Electron files without importing its auto-downloading entry point", async () => {
  const packagePath = await temporaryDirectory("agent-recall-electron-no-implicit-download-");
  const root = path.join(packagePath, "node_modules", "electron");
  const executable = process.platform === "darwin" ? "Electron.app/Contents/MacOS/Electron" : process.platform === "win32" ? "electron.exe" : "electron";
  const app = process.platform === "darwin" ? "Electron.app/Contents/Resources/default_app.asar" : "resources/default_app.asar";
  await mkdir(path.dirname(path.join(root, "dist", executable)), { recursive: true });
  await mkdir(path.dirname(path.join(root, "dist", app)), { recursive: true });
  await writeFile(path.join(root, "index.js"), 'throw new Error("Electron entry point started an unexpected download");');
  await writeFile(path.join(root, "install.js"), 'throw new Error("A ready runtime must not be downloaded");');
  await writeFile(path.join(root, "package.json"), JSON.stringify({ version: "42.3.0" }));
  await writeFile(path.join(root, "path.txt"), executable);
  await writeFile(path.join(root, "dist", executable), "v42.3.0");
  await writeFile(path.join(root, "dist", app), "fixture");
  await writeFile(path.join(root, "dist", "version"), "42.3.0");
  await ensureInstalledElectron({ packagePath, execFileImpl: electronFixtureExec, timeoutMs: 1000, homeDir: packagePath });
});


for (const mode of ["404", "checksum", "range"]) test(`rejects a permanent ${mode} download error without installing or retrying`, async () => {
  const directory = await temporaryDirectory("agent-recall-download-integrity-");
  const value = manifest();
  let calls = 0;
  await assert.rejects(downloadUpdatePackage(value, path.join(directory, "archive.tgz"), {
    retryDelayMs: 1,
    fetchImpl: async () => {
      calls += 1;
      if (mode === "404") return new Response("missing", { status: 404 });
      if (mode === "range") return new Response("bad", { status: 206, headers: { "content-range": "bytes 1-3/4" } });
      return new Response("corrupt bytes", { status: 200 });
    },
  }), mode === "404" ? /404/ : mode === "range" ? /Content-Range/ : /checksum mismatch/);
  assert.equal(calls, 1);
});

test("executes real Windows .cmd launchers inside directories with spaces without shell splitting", {
  skip: process.platform !== "win32",
}, async () => {
  const directory = await temporaryDirectory("agent-recall-win-spaces-");
  const spacedDir = path.join(directory, "Program Files", "First Last");
  const npmShim = path.join(spacedDir, "npm.cmd");
  const appShim = path.join(spacedDir, "agent-recall.cmd");
  const marker = path.join(spacedDir, "launched.json");
  await mkdir(spacedDir, { recursive: true });
  await writeFile(npmShim, `@echo off\r\necho ${spacedDir}\r\n`, "utf8");
  await writeFile(
    appShim,
    `@echo off\r\n"${process.execPath}" -e "require('node:fs').writeFileSync(process.argv[1], JSON.stringify(process.argv.slice(2)))" "${marker}" %*\r\n`,
    "utf8",
  );

  const resolvedCommand = globalCommandPath({ npmCommand: npmShim });
  assert.equal(resolvedCommand, path.join(spacedDir, "agent-recall.cmd"));

  const expectedArgs = ["--no-update-check", 'say "hi & bye" %TEMP%'];
  launchInstalledApp({ command: resolvedCommand, args: expectedArgs });
  const deadline = Date.now() + 10_000;
  let content = null;
  while (Date.now() < deadline && !content) {
    try {
      content = JSON.parse(await readFile(marker, "utf8"));
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  assert.deepEqual(content, expectedArgs);
});

test("uses --no-sandbox only for Linux Electron version probes", async () => {
  for (const targetPlatform of ["linux", "darwin"]) {
    const packagePath = await temporaryDirectory(`agent-recall-electron-probe-${targetPlatform}-`);
    const root = path.join(packagePath, "node_modules", "electron");
    const executable = targetPlatform === "darwin" ? "Electron.app/Contents/MacOS/Electron" : "electron";
    const app = targetPlatform === "darwin" ? "Electron.app/Contents/Resources/default_app.asar" : "resources/default_app.asar";
    await mkdir(path.dirname(path.join(root, "dist", executable)), { recursive: true });
    await mkdir(path.dirname(path.join(root, "dist", app)), { recursive: true });
    await writeFile(path.join(root, "package.json"), JSON.stringify({ version: "42.3.0" }));
    await writeFile(path.join(root, "path.txt"), executable);
    await writeFile(path.join(root, "dist", executable), "v42.3.0");
    await writeFile(path.join(root, "dist", app), "fixture");
    await writeFile(path.join(root, "dist", "version"), "42.3.0");

    let probedArgs = null;
    await ensureInstalledElectron({
      packagePath,
      platform: targetPlatform,
      timeoutMs: 1_000,
      execFileImpl: async (command, args) => {
        if (command === process.execPath) {
          return { stdout: path.join(root, "dist", executable), stderr: "" };
        }
        probedArgs = args;
        return { stdout: "v42.3.0\n", stderr: "" };
      },
    });
    assert.deepEqual(probedArgs, targetPlatform === "linux" ? ["--no-sandbox", "--version"] : ["--version"]);
  }
});

test("reports Linux sandbox crashes and succeeds on clean handoff or healthy launch through agent-recall CLI", {
  skip: process.platform !== "linux",
}, async () => {
  const packagePath = await temporaryDirectory("agent-recall-linux-cli-launch-");
  const home = path.join(packagePath, "home");
  const binDir = path.join(packagePath, "bin");
  const electronDir = path.join(packagePath, "node_modules", "electron");
  const distDir = path.join(electronDir, "dist");
  const fakeElectron = path.join(distDir, "electron");
  await mkdir(home, { recursive: true });
  await mkdir(binDir, { recursive: true });
  await mkdir(path.join(distDir, "resources"), { recursive: true });
  await writeFile(path.join(packagePath, "package.json"), JSON.stringify({ name: "agent-recall", version: "2.0.0" }));
  await Promise.all(
    ["agent-recall.cjs", "update-client.cjs", "staged-package-dependencies.cjs"].map((file) =>
      copyFile(new URL(`../bin/${file}`, import.meta.url), path.join(binDir, file)),
    ),
  );
  await writeFile(path.join(electronDir, "package.json"), JSON.stringify({ version: "42.3.0" }));
  await writeFile(path.join(electronDir, "index.js"), 'module.exports = require("node:path").join(__dirname, "dist", "electron");\n');
  await writeFile(path.join(electronDir, "path.txt"), "electron");
  await writeFile(path.join(distDir, "version"), "42.3.0");
  await writeFile(path.join(distDir, "resources", "default_app.asar"), "ok");

  const runCli = (script) => writeFile(fakeElectron, script, { mode: 0o755 }).then(() =>
    execFileAsync(process.execPath, [path.join(binDir, "agent-recall.cjs"), "--no-update-check"], {
      env: { ...process.env, HOME: home },
      timeout: 10_000,
    }),
  );

  // 1. Sandbox crash: must fail non-zero and report diagnostic guidance.
  await assert.rejects(
    runCli([
      "#!/bin/sh",
      'if [ "$1" = "--no-sandbox" ] && [ "$2" = "--version" ]; then echo v42.3.0; exit 0; fi',
      'echo "[123:FATAL:sandbox/linux/suid/client/setuid_sandbox_host.cc:166] SUID sandbox not configured" >&2',
      "exit 1",
    ].join("\n") + "\n"),
    (error) => {
      assert.equal(error.code, 1);
      assert.match(error.stderr, /AgentRecall 启动失败/);
      assert.match(error.stderr, /setuid_sandbox_host/);
      assert.match(error.stderr, /chrome-sandbox/);
      return true;
    },
  );

  // 2. Single-instance clean handoff (exit 0) must succeed without stderr.
  const handoff = await runCli([
    "#!/bin/sh",
    'if [ "$1" = "--no-sandbox" ] && [ "$2" = "--version" ]; then echo v42.3.0; exit 0; fi',
    "exit 0",
  ].join("\n") + "\n");
  assert.equal(handoff.stderr, "");

  // 3. Healthy long-lived Electron process must detach cleanly after grace window.
  const pidFile = path.join(packagePath, "healthy.pid");
  try {
    const healthy = await runCli([
      "#!/bin/sh",
      'if [ "$1" = "--no-sandbox" ] && [ "$2" = "--version" ]; then echo v42.3.0; exit 0; fi',
      `echo $$ > "${pidFile}"`,
      "sleep 10",
    ].join("\n") + "\n");
    assert.equal(healthy.stderr, "");
  } finally {
    try {
      const childPid = Number((await readFile(pidFile, "utf8")).trim());
      if (Number.isInteger(childPid) && childPid > 0) process.kill(childPid, "SIGTERM");
    } catch {
      // Child may have already exited.
    }
  }
});
