import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const temporaryDirectories = new Set();
const spawnedPids = new Set();

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function stopProcess(pid) {
  if (!Number.isInteger(pid) || pid <= 0 || !isProcessAlive(pid)) return;
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    return;
  }
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline && isProcessAlive(pid)) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  if (isProcessAlive(pid)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // 进程可能已在竞态中退出。
    }
  }
}

after(async () => {
  await Promise.all([...spawnedPids].map((pid) => stopProcess(pid)));
  await Promise.all([...temporaryDirectories].map((directory) =>
    rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })));
});

/**
 * 在隔离临时目录构建可执行的合成 agent-recall 包与 fake Electron 运行时，
 * 直接端到端运行真实的 bin/agent-recall.cjs。
 */
async function createLauncherFixture() {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), "agent-recall-launcher-test-"));
  temporaryDirectories.add(rootDir);
  const homeDir = path.join(rootDir, "home");
  const packageDir = path.join(rootDir, "package");
  const binDir = path.join(packageDir, "bin");
  const electronDir = path.join(packageDir, "node_modules", "electron");
  const distDir = path.join(electronDir, "dist");

  await mkdir(homeDir, { recursive: true });
  await mkdir(binDir, { recursive: true });
  await mkdir(distDir, { recursive: true });

  await Promise.all([
    copyFile(path.join(APP_ROOT, "bin", "agent-recall.cjs"), path.join(binDir, "agent-recall.cjs")),
    copyFile(path.join(APP_ROOT, "bin", "update-client.cjs"), path.join(binDir, "update-client.cjs")),
    copyFile(path.join(APP_ROOT, "bin", "staged-package-dependencies.cjs"), path.join(binDir, "staged-package-dependencies.cjs")),
    copyFile(path.join(APP_ROOT, "bin", "install-macos-app.cjs"), path.join(binDir, "install-macos-app.cjs")),
  ]);

  const fakeVersion = process.platform === "win32" ? process.versions.node : "42.9.2";
  await writeFile(
    path.join(packageDir, "package.json"),
    `${JSON.stringify({ name: "agent-recall", version: "2.6.0", main: "fake-electron-app.cjs" }, null, 2)}\n`,
    "utf8",
  );
  await writeFile(
    path.join(electronDir, "package.json"),
    `${JSON.stringify({ name: "electron", version: fakeVersion }, null, 2)}\n`,
    "utf8",
  );
  await writeFile(
    path.join(electronDir, "index.js"),
    'const fs = require("node:fs");\nconst path = require("node:path");\nmodule.exports = path.join(__dirname, "dist", fs.readFileSync(path.join(__dirname, "path.txt"), "utf8").trim());\n',
    "utf8",
  );
  await writeFile(path.join(distDir, "version"), `${fakeVersion}\n`, "utf8");

  const fakeAppScript = path.join(packageDir, "fake-electron-app.cjs");
  await writeFile(
    fakeAppScript,
    `const fs = require("node:fs");
const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write("v${fakeVersion}\\n");
  process.exit(0);
}
if (process.env.FAKE_ARGS_FILE) {
  fs.writeFileSync(process.env.FAKE_ARGS_FILE, JSON.stringify(args), "utf8");
}
const mode = process.env.FAKE_ELECTRON_MODE || "exit-0";
if (mode === "exit-133") {
  process.stderr.write("[12345:FATAL:sandbox/linux/suid/client/setuid_sandbox_host.cc:166] The SUID sandbox helper binary was found, but is not configured correctly.\\n");
  process.exit(133);
}
if (mode === "signal-sigtrap") {
  process.stderr.write("[12345:FATAL:sandbox/linux/suid/client/setuid_sandbox_host.cc:166] No usable sandbox!\\n");
  process.kill(process.pid, "SIGTRAP");
}
if (mode === "reopen-exit-0") {
  process.stderr.write("Existing instance focused.\\n");
  setTimeout(() => process.exit(0), 60);
}
if (mode === "stay-alive") {
  if (process.env.FAKE_PID_FILE) {
    fs.writeFileSync(process.env.FAKE_PID_FILE, String(process.pid), "utf8");
  }
  const timer = setInterval(() => {
    process.stderr.write("heartbeat\\n");
  }, 150);
  setTimeout(() => {
    clearInterval(timer);
    process.exit(0);
  }, 15000);
}
`,
    "utf8",
  );

  let relativeExecutable;
  let defaultAppPath;
  if (process.platform === "darwin") {
    relativeExecutable = path.join("Electron.app", "Contents", "MacOS", "Electron");
    defaultAppPath = path.join(distDir, "Electron.app", "Contents", "Resources", "default_app.asar");
  } else if (process.platform === "win32") {
    relativeExecutable = "electron.exe";
    defaultAppPath = path.join(distDir, "resources", "default_app.asar");
  } else {
    relativeExecutable = "electron";
    defaultAppPath = path.join(distDir, "resources", "default_app.asar");
  }

  const executablePath = path.join(distDir, relativeExecutable);
  await mkdir(path.dirname(executablePath), { recursive: true });
  await mkdir(path.dirname(defaultAppPath), { recursive: true });
  await writeFile(defaultAppPath, "", "utf8");
  await writeFile(path.join(electronDir, "path.txt"), `${relativeExecutable}\n`, "utf8");

  if (process.platform === "win32") {
    await copyFile(process.execPath, executablePath);
  } else {
    const escapedNode = process.execPath.replace(/"/g, '\\"');
    const escapedScript = fakeAppScript.replace(/"/g, '\\"');
    await writeFile(executablePath, `#!/bin/sh\nexec "${escapedNode}" "${escapedScript}" "$@"\n`, "utf8");
    await chmod(executablePath, 0o755);
  }

  return { rootDir, homeDir, packageDir, launcherPath: path.join(binDir, "agent-recall.cjs") };
}

function runLauncher(fixture, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const child = spawn(process.execPath, [fixture.launcherPath, "--no-update-check"], {
      env: {
        ...process.env,
        HOME: fixture.homeDir,
        USERPROFILE: fixture.homeDir,
        AGENT_RECALL_TEST_HOME: fixture.homeDir,
        npm_config_prefix: path.join(fixture.rootDir, "prefix"),
        TMPDIR: fixture.rootDir,
        TMP: fixture.rootDir,
        TEMP: fixture.rootDir,
        ...extraEnv,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk.toString("utf8"); });
    child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
    child.once("error", reject);
    child.once("close", (code, signal) => {
      resolve({ code, signal, stdout, stderr, elapsedMs: Date.now() - startedAt });
    });
  });
}

test("reports a missing Electron executable after runtime validation", async () => {
  const fixture = await createLauncherFixture();
  await writeFile(
    path.join(fixture.packageDir, "node_modules", "electron", "index.js"),
    'module.exports = require("node:path").join(__dirname, "missing-electron");',
  );
  const result = await runLauncher(fixture);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /AgentRecall 桌面端启动失败：.*ENOENT/);
  assert.match(result.stderr, /Install\.md/);
});

test("returns non-zero with failure details and troubleshooting link when Electron exits with code 133", async () => {
  const fixture = await createLauncherFixture();
  const argsFile = path.join(fixture.rootDir, "args-133.json");
  const result = await runLauncher(fixture, {
    FAKE_ELECTRON_MODE: "exit-133",
    FAKE_ARGS_FILE: argsFile,
  });

  assert.equal(result.code, 133);
  assert.match(result.stderr, /AgentRecall 桌面端启动失败/);
  assert.match(result.stderr, /133/);
  assert.match(result.stderr, /setuid_sandbox_host/);
  assert.match(result.stderr, /Install\.md/);
  if (process.platform === "linux") {
    assert.match(result.stderr, /AppArmor|沙箱/);
    assert.match(result.stderr, /不要全局放宽 AppArmor/);
  }

  const launchedArgs = JSON.parse(await readFile(argsFile, "utf8"));
  assert.equal(launchedArgs.includes("--no-sandbox"), false);
});

test("returns non-zero when Electron is terminated by a signal during startup", { skip: process.platform === "win32" }, async () => {
  const fixture = await createLauncherFixture();
  const result = await runLauncher(fixture, {
    FAKE_ELECTRON_MODE: "signal-sigtrap",
  });

  const expectedCode = 128 + (os.constants.signals.SIGTRAP || 5);
  assert.equal(result.code, expectedCode);
  assert.match(result.stderr, /SIGTRAP/);
  assert.match(result.stderr, /No usable sandbox/);
  assert.match(result.stderr, /Install\.md/);
});

test("returns 0 without false error when a second instance exits cleanly after focusing the existing window", async () => {
  const fixture = await createLauncherFixture();
  const result = await runLauncher(fixture, {
    FAKE_ELECTRON_MODE: "reopen-exit-0",
  });

  assert.equal(result.code, 0);
  assert.doesNotMatch(result.stderr, /启动失败/);
  assert.ok(result.elapsedMs < 8000, `expected prompt exit on second-instance handoff, took ${result.elapsedMs}ms`);
});

test("returns terminal promptly when Electron stays alive and keeps child alive after launcher exits", async () => {
  const fixture = await createLauncherFixture();
  const pidFile = path.join(fixture.rootDir, "alive.pid");
  const result = await runLauncher(fixture, {
    FAKE_ELECTRON_MODE: "stay-alive",
    FAKE_PID_FILE: pidFile,
  });

  assert.equal(result.code, 0);
  assert.doesNotMatch(result.stderr, /启动失败/);
  // 子进程会存活 15 秒；在此之前返回即可证明启动器已及时交还终端。
  assert.ok(result.elapsedMs >= 1300 && result.elapsedMs < 8000, `unexpected launch handoff duration: ${result.elapsedMs}ms`);

  const childPid = Number(fs.readFileSync(pidFile, "utf8").trim());
  spawnedPids.add(childPid);
  // 等待父进程退出后的后续 stderr 心跳写入，验证子进程不会因管道断开而崩溃。
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal(isProcessAlive(childPid), true);
  await stopProcess(childPid);
});
