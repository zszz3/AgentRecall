#!/usr/bin/env node
"use strict";

// Launches the built Electron app from a global npm install. Running through
// Node (rather than a double-clicked .app bundle) means macOS Gatekeeper does
// not require code signing or notarization.
const { spawn } = require("node:child_process");
const crypto = require("node:crypto");
const { constants: fsConstants } = require("node:fs");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const readline = require("node:readline/promises");
const { pathToFileURL } = require("node:url");

const DESKTOP_LAUNCH_OBSERVE_MS = 1500;
const DESKTOP_LAUNCH_LOG_PREFIX = "agent-recall-launch-";
const DESKTOP_LAUNCH_LOG_MAX_AGE_MS = 60 * 60 * 1000;
const DESKTOP_LAUNCH_MAX_LOG_BYTES = 16 * 1024;
const DESKTOP_LAUNCH_MAX_DISPLAY_CHARS = 1500;
const DESKTOP_LAUNCH_MAX_DISPLAY_LINES = 12;
const INSTALL_TROUBLESHOOTING_URL_LINUX = "https://github.com/zszz3/AgentRecall/blob/main/Install.md#ubuntu-x86_64-桌面";
const INSTALL_TROUBLESHOOTING_URL_DEFAULT = "https://github.com/zszz3/AgentRecall/blob/main/Install.md#常见问题排查";

const CLI_SUBCOMMANDS = new Set([
  "init",
  "status",
  "doctor",
  "session",
  "resource",
  "team",
  "directory",
  "skill",
  "work-config",
  "project",
]);

async function runUnifiedCli(argv, version) {
  const packagePath = path.resolve(__dirname, "..");
  const bundlePath = path.join(packagePath, "out", "cli", "index.js");
  try {
    await fs.access(bundlePath);
  } catch {
    const message = "未找到已构建的 CLI 模块（out/cli/index.js），请先运行 npm run build。";
    if (argv.includes("--json")) {
      process.stdout.write(`${JSON.stringify({ ok: false, error: { code: "CLI_NOT_BUILT", message } })}\n`);
    } else {
      process.stderr.write(`${message}\n`);
    }
    return 1;
  }
  const { runCli } = await import(pathToFileURL(bundlePath).href);
  return runCli(argv, { version, packagePath });
}

function parseDesktopFlags(argv) {
  let waitPid = NaN;
  const flags = new Set();
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--wait-pid") {
      const value = argv[index + 1];
      if (!value || !/^\d+$/.test(value)) return null;
      waitPid = Number(value);
      index += 1;
      continue;
    }
    if (arg === "--check-update" || arg === "--update" || arg === "--no-update-check") {
      flags.add(arg);
      continue;
    }
    if (process.platform === "darwin" && arg.startsWith("-psn_")) {
      continue;
    }
    return null;
  }
  return { flags, waitPid };
}

const {
  checkForUpdate,
  currentVersion,
  ensureElectronRuntimeForLaunch,
  formatUpdateNotice,
  isElectronRuntimeReady,
  readUpdatePreference,
  recoverInterruptedUpdate,
  skipUpdateVersion,
  snoozeUpdatePrompt,
  waitForUpdateCompletion,
  waitForProcessExit,
} = require("./update-client.cjs");

async function scheduleUpdate(manifest, { stopApp }) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "agent-recall-apply-"));
  const manifestPath = path.join(directory, "update.json");
  await fs.writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  const args = [path.join(__dirname, "apply-update.cjs"), "--manifest", manifestPath];
  if (stopApp) args.push("--stop-app");
  const child = spawn(process.execPath, args, {
    stdio: "inherit",
    env: { ...process.env, AGENT_RECALL_NODE_PATH: process.execPath },
  });
  const exitCode = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (signal) reject(new Error(`更新进程被信号 ${signal} 中止。`));
      else resolve(code ?? 1);
    });
  }).catch(async (error) => {
    await fs.rm(directory, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  });
  if (exitCode !== 0) throw new Error("更新未完成，请查看上方错误信息。");
}

function resolveNonZeroExitCode(code, signal) {
  if (signal) {
    const signalNumber = os.constants.signals?.[signal];
    if (Number.isInteger(signalNumber) && signalNumber > 0) {
      return 128 + signalNumber;
    }
    return 1;
  }
  if (Number.isInteger(code) && code > 0 && code <= 255) {
    return code;
  }
  return 1;
}

async function cleanupStaleLaunchLogs() {
  const tmpDir = os.tmpdir();
  let entries;
  try {
    entries = await fs.readdir(tmpDir);
  } catch {
    // 临时目录不可枚举时跳过历史日志清理，不影响本次启动。
    return;
  }
  const cutoff = Date.now() - DESKTOP_LAUNCH_LOG_MAX_AGE_MS;
  await Promise.all(entries.map(async (name) => {
    if (!name.startsWith(DESKTOP_LAUNCH_LOG_PREFIX) || !name.endsWith(".log")) return;
    const filePath = path.join(tmpDir, name);
    try {
      const stat = await fs.stat(filePath);
      if (stat.mtimeMs < cutoff) {
        await fs.rm(filePath, { force: true });
      }
    } catch {
      // 文件可能已被其他实例清理或正被运行中的 Windows 进程占用，忽略该预期失败。
    }
  }));
}

async function readLaunchStderrSummary(logPath) {
  let handle = null;
  try {
    handle = await fs.open(logPath, "r");
    const stat = await handle.stat();
    const length = Math.min(stat.size, DESKTOP_LAUNCH_MAX_LOG_BYTES);
    if (length <= 0) return "";
    // 优先读取末尾内容，避免启动前期的无关警告挤掉真正的致命报错。
    const offset = Math.max(0, stat.size - length);
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, offset);
    const raw = buffer.subarray(0, bytesRead).toString("utf8").replace(/\r\n/g, "\n").trim();
    if (!raw) return "";
    const lines = raw.split("\n").map((line) => line.trimEnd()).filter((line) => line.trim().length > 0);
    const tailLines = lines.slice(-DESKTOP_LAUNCH_MAX_DISPLAY_LINES);
    let summary = tailLines.join("\n");
    if (summary.length > DESKTOP_LAUNCH_MAX_DISPLAY_CHARS) {
      summary = `...${summary.slice(-(DESKTOP_LAUNCH_MAX_DISPLAY_CHARS - 3))}`;
    } else if (lines.length > tailLines.length || offset > 0) {
      summary = `...\n${summary}`;
    }
    return summary;
  } catch {
    // 日志文件不存在或尚未写入任何输出时按空输出处理。
    return "";
  } finally {
    if (handle) await handle.close().catch(() => undefined);
  }
}

function formatLaunchFailure({ code, signal, spawnError, stderrText, electronPath, platform = process.platform }) {
  const exitCode = spawnError ? 1 : resolveNonZeroExitCode(code, signal);
  const lines = [];
  if (spawnError) {
    lines.push(`AgentRecall 桌面端启动失败：${spawnError.message}`);
  } else if (signal) {
    lines.push(`AgentRecall 桌面端启动失败：进程被信号 ${signal} 中止（退出码 ${exitCode}）。`);
  } else {
    lines.push(`AgentRecall 桌面端启动失败：进程异常退出（退出码 ${exitCode}）。`);
  }

  if (platform === "linux" && stderrText) {
    if (/suid sandbox|chrome-sandbox|setuid_sandbox_host|no usable sandbox|user namespace|apparmor/i.test(stderrText)) {
      lines.push("原因：当前 Linux 环境的沙箱或 AppArmor 策略阻止了未注册路径下的 Electron 启动（AgentRecall 保留 Electron 沙箱，不通过关闭沙箱绕过）。");
      lines.push(`建议：请向管理员提供 Electron 路径（${electronPath}）与对应的 AppArmor 拒绝记录核对本机策略，不要全局放宽 AppArmor 或修改用户目录权限。`);
    } else if (/missing x server|\$display|wayland display|ozoneplatform|cannot open display/i.test(stderrText)) {
      lines.push("原因：未检测到可用的图形桌面会话（DISPLAY / WAYLAND_DISPLAY）。请在已登录的桌面终端中运行 agent-recall。");
    }
  }

  if (stderrText) {
    lines.push("进程输出：");
    lines.push(stderrText);
  }

  const guideUrl = platform === "linux" ? INSTALL_TROUBLESHOOTING_URL_LINUX : INSTALL_TROUBLESHOOTING_URL_DEFAULT;
  lines.push(`排障文档：${guideUrl}`);
  return `${lines.join("\n")}\n`;
}

async function launchApp() {
  // The `electron` dependency resolves to the path of the Electron executable.
  const electronPath = require("electron");
  const appPath = path.join(__dirname, "..");
  const environment = { ...process.env };
  environment.AGENT_RECALL_NODE_PATH = process.execPath;
  if (environment.AGENT_RECALL_SOURCE_BUILD !== "1") {
    environment.AGENT_RECALL_RELEASE_BUILD = "1";
  } else {
    delete environment.AGENT_RECALL_RELEASE_BUILD;
  }
  delete environment.ELECTRON_RUN_AS_NODE;

  await cleanupStaleLaunchLogs();

  // 将子进程 stderr 接入独占临时文件而非 pipe，既可在启动期捕获沙箱等崩溃输出，
  // 又能在父进程退出交还终端后避免子进程因断开管道收到 EPIPE / SIGPIPE。
  const stderrLogPath = path.join(
    os.tmpdir(),
    `${DESKTOP_LAUNCH_LOG_PREFIX}${process.pid}-${crypto.randomBytes(6).toString("hex")}.log`,
  );
  const stderrHandle = await fs.open(
    stderrLogPath,
    fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_RDWR,
    0o600,
  );

  let child;
  try {
    child = spawn(electronPath, [appPath], {
      detached: true,
      stdio: ["ignore", "ignore", stderrHandle.fd],
      env: environment,
    });
  } catch (error) {
    await stderrHandle.close().catch(() => undefined);
    await fs.rm(stderrLogPath, { force: true }).catch(() => undefined);
    process.stderr.write(formatLaunchFailure({
      spawnError: error instanceof Error ? error : new Error(String(error)),
      stderrText: "",
      electronPath,
    }));
    return 1;
  }
  const launchResult = new Promise((resolve) => {
    let settled = false;
    let timer = null;

    const cleanupListeners = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      child.off("error", onError);
      child.off("exit", onExit);
    };

    const removeLogBestEffort = async () => {
      try {
        await fs.rm(stderrLogPath, { force: true });
      } catch {
        // Windows 上运行中子进程仍持有文件句柄时会返回 EBUSY/EPERM，留待后续清理。
      }
    };

    const onError = async (error) => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      const stderrText = await readLaunchStderrSummary(stderrLogPath);
      await removeLogBestEffort();
      process.stderr.write(formatLaunchFailure({
        spawnError: error,
        stderrText,
        electronPath,
      }));
      resolve(1);
    };

    const onExit = async (code, signal) => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      if (code === 0 && !signal) {
        // 再次运行命令唤起已有窗口时，第二个实例会因单实例锁以 0 正常退出，不视为失败。
        await removeLogBestEffort();
        resolve(0);
        return;
      }
      const stderrText = await readLaunchStderrSummary(stderrLogPath);
      await removeLogBestEffort();
      process.stderr.write(formatLaunchFailure({
        code,
        signal,
        stderrText,
        electronPath,
      }));
      resolve(resolveNonZeroExitCode(code, signal));
    };

    child.once("error", onError);
    child.once("exit", onExit);

    timer = setTimeout(async () => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      child.unref();
      await removeLogBestEffort();
      resolve(0);
    }, DESKTOP_LAUNCH_OBSERVE_MS);
  });
  await stderrHandle.close();
  return launchResult;
}

async function main() {
  const argv = process.argv.slice(2);
  const first = argv[0];
  const version = currentVersion();

  if (first === "backend") {
    process.exitCode = await require("./session-backend-cli.cjs").runSessionBackendCommand(argv);
    return;
  }
  if (first === "help" || argv.includes("--help") || argv.includes("-h") || CLI_SUBCOMMANDS.has(first)) {
    const normalized = first === "help" ? ["--help", ...argv.slice(1)] : argv;
    process.exitCode = await runUnifiedCli(normalized, version);
    return;
  }
  if (
    argv.length >= 1
    && argv.length <= 2
    && argv.every((arg) => arg === "--version" || arg === "-v" || arg === "--json")
    && argv.some((arg) => arg === "--version" || arg === "-v")
  ) {
    if (argv.includes("--json")) {
      process.stdout.write(`${JSON.stringify({ ok: true, data: { version } })}\n`);
    } else {
      process.stdout.write(`${version}\n`);
    }
    return;
  }
  if (argv.length === 1 && first === "uninstall") {
    const { uninstall } = require("./uninstall.cjs");
    const result = await uninstall();
    for (const message of result.messages) process.stdout.write(`${message}\n`);
    for (const error of result.errors) process.stderr.write(`${error}\n`);
    if (result.errors.length > 0) process.exitCode = 1;
    return;
  }
  if (argv.length === 1 && first === "install-app") {
    const { installMacosApp } = require("./install-macos-app.cjs");
    const result = installMacosApp();
    if (result.status === "installed") {
      process.stdout.write(`已生成 ${result.appPath}，现在可以从 Launchpad / Spotlight / Dock 打开 AgentRecall。\n`);
      for (const warning of result.warnings) process.stdout.write(`${warning}\n`);
    } else if (result.status === "unsupported") {
      process.stdout.write("install-app 目前仅支持 macOS。\n");
    } else {
      process.stderr.write(`生成 AgentRecall.app 失败：${result.detail}\n`);
      process.exitCode = 1;
    }
    return;
  }

  const parsedDesktop = parseDesktopFlags(argv);
  if (!parsedDesktop) {
    const message = "未知命令或选项，请运行 agent-recall --help 查看用法。";
    if (argv.includes("--json")) {
      process.stdout.write(`${JSON.stringify({ ok: false, error: { code: "INVALID_ARGUMENTS", message } })}\n`);
    } else {
      process.stderr.write(`${message}\n`);
    }
    process.exitCode = 2;
    return;
  }
  const args = parsedDesktop.flags;
  const waitPid = parsedDesktop.waitPid;

  const explicitCheck = args.has("--check-update") || args.has("--update");
  const preferenceEnabled = await readUpdatePreference();
  const checkDisabled = args.has("--no-update-check") || process.env.AGENT_RECALL_NO_UPDATE_CHECK === "1" || !preferenceEnabled;
  let result = null;
  if (!checkDisabled || explicitCheck) {
    result = await checkForUpdate({ currentVersion: version, force: explicitCheck });
  }

  if (args.has("--check-update")) {
    if (result?.error) process.stderr.write(`检查更新失败：${result.error}\n`);
    else if (result?.updateAvailable) process.stdout.write(`${formatUpdateNotice(result)}\n`);
    else process.stdout.write(`AgentRecall v${version} 已是最新版本。\n`);
    return;
  }

  if (args.has("--update")) {
    if (!result?.updateAvailable || !result.manifest) {
      if (result?.error) throw new Error(`检查更新失败：${result.error}`);
      process.stdout.write(`AgentRecall v${version} 已是最新版本。\n`);
      return;
    }
    process.stdout.write(`${formatUpdateNotice(result)}\n\n正在准备更新，完成后会自动启动应用。\n`);
    await scheduleUpdate(result.manifest, { stopApp: true });
    return;
  }

  if (result?.updateAvailable && result.manifest && !result.updateSkipped && !result.promptSnoozed && process.stdin.isTTY && process.stdout.isTTY) {
    process.stdout.write(`${formatUpdateNotice(result)}\n\n`);
    const prompt = readline.createInterface({ input: process.stdin, output: process.stdout });
    const answer = await prompt.question("请选择：[1] 更新  [2] 跳过  [3] 跳过，直至下个版本  (默认 2): ");
    prompt.close();
    const choice = answer.trim().toLowerCase();
    if (choice === "1" || choice === "u" || choice === "update" || /^y(?:es)?$/i.test(choice)) {
      process.stdout.write("正在准备更新，完成后会自动启动应用。\n");
      await scheduleUpdate(result.manifest, { stopApp: true });
      return;
    }
    if (choice === "3" || choice === "s" || choice === "skip-version") {
      await skipUpdateVersion(result.manifest.version);
      process.stdout.write(`已跳过 v${result.manifest.version}，下个版本发布前不再提示。\n`);
    } else {
      await snoozeUpdatePrompt(result.manifest.version);
      process.stdout.write("本次已跳过，之后仍会提示该版本。\n");
    }
  }

  if (Number.isInteger(waitPid) && waitPid > 0 && waitPid !== process.pid) {
    await waitForProcessExit(waitPid, 30_000);
  }
  await waitForUpdateCompletion({
    onWait: () => {
      if (process.stdout.isTTY) process.stdout.write("正在等待自动更新完成...\n");
    },
  });
  await recoverInterruptedUpdate();
  const packagePath = path.resolve(__dirname, "..");
  try {
    await ensureElectronRuntimeForLaunch({
      packagePath,
      nodePath: process.execPath,
      onWait: () => {
        if (process.stdout.isTTY) process.stdout.write("正在等待 Electron 运行时准备完成...\n");
      },
    });
  } catch (error) {
    if (!isElectronRuntimeReady(packagePath)) throw error;
    if (process.stdout.isTTY) process.stdout.write("Electron 运行时校验失败，已检测到可用运行时，继续启动应用。\n");
  }
  if (process.platform === "darwin") {
    const { findInstalledMacosApp, installMacosApp, readInstalledMacosAppVersion } = require("./install-macos-app.cjs");
    const installedApp = findInstalledMacosApp();
    if (installedApp) {
      // The app bundle only regenerates on install-app, so its baked paths and
      // plist version go stale across upgrades; refresh it whenever the
      // recorded version drifts from the running install (#499).
      if (readInstalledMacosAppVersion(installedApp) !== version) installMacosApp();
    } else if (process.stdout.isTTY) {
      process.stdout.write("提示：运行 `agent-recall install-app` 后，可以像普通 App 一样从 Launchpad / Spotlight 打开。\n");
    }
  }
  const launchExitCode = await launchApp();
  if (launchExitCode !== 0) {
    process.exitCode = launchExitCode;
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
