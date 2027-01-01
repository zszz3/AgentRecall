import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { access, copyFile, cp, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";

const execFileAsync = promisify(execFile);
const supportedPackageNames = new Set(["agent-recall"]);
const defaultMirrors = [
  "https://github.com/electron/electron/releases/download/",
  "https://npmmirror.com/mirrors/electron/",
];
const staleStagingAgeMs = 24 * 60 * 60 * 1000;
const staleCleanupRaceCodes = new Set(["EBUSY", "ENOENT", "ENOTEMPTY", "EPERM"]);
const transientLockCodes = new Set(["EBUSY", "EPERM", "EACCES", "ENOTEMPTY"]);

async function retryOnTransientLock(operation, { maxRetries = 8, retryDelayMs = 50 } = {}) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      if (!transientLockCodes.has(error?.code) || attempt >= maxRetries) throw error;
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs * (attempt + 1)));
    }
  }
}

async function renameWithRetry(source, destination, options = {}) {
  const renameImpl = options.renameImpl ?? rename;
  return retryOnTransientLock(() => renameImpl(source, destination), options);
}

async function rmWithRetry(targetPath, rmOptions, options = {}) {
  const rmImpl = options.rmImpl ?? rm;
  return retryOnTransientLock(() => rmImpl(targetPath, rmOptions), options);
}

function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: options.stdio ?? "inherit",
      shell: false,
      windowsHide: true,
      env: options.env ?? process.env,
    });
    let stderr = "";
    child.stderr?.on("data", (chunk) => {
      stderr += chunk;
    });
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (signal) reject(new Error(`${command} stopped by ${signal}.`));
      else if (code !== 0) reject(new Error(stderr.trim() || `${command} exited with code ${code ?? 1}.`));
      else resolve();
    });
  });
}

const plistBuddyPath = "/usr/libexec/PlistBuddy";
const lsregisterPath = "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";
const macOSBundleNameKeys = ["CFBundleName", "CFBundleDisplayName", "CFBundleExecutable"];
const macOSBundleId = "dev.zszz3.agent-recall-v2";
const macOSIconFile = "AppIcon.icns";

async function readBundleInfoValue(plistPath, key) {
  try {
    const { stdout } = await execFileAsync(plistBuddyPath, ["-c", `Print :${key}`, plistPath]);
    return stdout.trim();
  } catch (error) {
    if (/Does Not Exist/.test(error?.stderr ?? "")) return null;
    throw error;
  }
}

async function setBundleInfoValue(plistPath, key, value) {
  const existing = await readBundleInfoValue(plistPath, key);
  const command = existing === null ? `Add :${key} string "${value}"` : `Set :${key} "${value}"`;
  await run(plistBuddyPath, ["-c", command, plistPath], { stdio: ["ignore", "inherit", "pipe"] });
}

async function fileExists(targetPath) {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function buildIcnsFromPng(sourceIconPath, destinationIcnsPath) {
  const workDir = await mkdtemp(path.join(os.tmpdir(), "agent-recall-icns-"));
  const iconsetDir = path.join(workDir, "AppIcon.iconset");
  try {
    await mkdir(iconsetDir, { recursive: true });
    for (const size of [16, 32, 64, 128, 256, 512, 1024]) {
      await run("/usr/bin/sips", ["-z", String(size), String(size), sourceIconPath, "--out", path.join(iconsetDir, `icon_${size}x${size}.png`)], {
        stdio: ["ignore", "ignore", "pipe"],
      });
    }
    for (const size of [16, 32, 128, 256, 512]) {
      await copyFile(
        path.join(iconsetDir, `icon_${size * 2}x${size * 2}.png`),
        path.join(iconsetDir, `icon_${size}x${size}@2x.png`),
      );
    }
    await rm(path.join(iconsetDir, "icon_64x64.png"), { force: true });
    await rm(path.join(iconsetDir, "icon_1024x1024.png"), { force: true });
    await run("/usr/bin/iconutil", ["-c", "icns", iconsetDir, "-o", destinationIcnsPath], {
      stdio: ["ignore", "ignore", "pipe"],
    });
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

export function developmentExecutable(platform, productName) {
  if (platform !== "darwin" && platform !== "mas") return null;
  return `${productName}.app/Contents/MacOS/${productName}`;
}

// macOS labels the Dock, Stage Manager badges, and Mission Control from the bundle directory,
// executable, Info.plist, and static .icns icon, ignoring runtime `app.dock.setIcon()`.
// A branded copy keeps the downloaded bundle intact for packaging while path.txt launches it.
async function ensureDevelopmentBundle({ absoluteAppDirectory, electronDirectory, executable, productName, platform }) {
  const relativeExecutable = developmentExecutable(platform, productName);
  if (!relativeExecutable) return;
  if (typeof productName !== "string" || !/^[\w .-]+$/.test(productName)) {
    throw new Error(`The Electron application package productName cannot label a macOS bundle: ${productName ?? "missing"}.`);
  }
  const distDirectory = path.join(electronDirectory, "dist");
  const pathFile = path.join(electronDirectory, "path.txt");
  const bundlePath = path.join(distDirectory, `${productName}.app`);
  const executablePath = path.join(distDirectory, ...relativeExecutable.split("/"));
  const plistPath = path.join(bundlePath, "Contents", "Info.plist");
  const resourcesPath = path.join(bundlePath, "Contents", "Resources");
  const appIconPath = path.join(resourcesPath, macOSIconFile);
  const oldElectronIconPath = path.join(resourcesPath, "electron.icns");
  const macosSourceIconPath = absoluteAppDirectory ? path.join(absoluteAppDirectory, "assets", "app-icon-macos.png") : null;
  const fallbackSourceIconPath = absoluteAppDirectory ? path.join(absoluteAppDirectory, "assets", "app-icon.png") : null;
  const sourceIconPath = macosSourceIconPath && (await fileExists(macosSourceIconPath))
    ? macosSourceIconPath
    : fallbackSourceIconPath && (await fileExists(fallbackSourceIconPath))
      ? fallbackSourceIconPath
      : null;
  const hasSourceIcon = sourceIconPath !== null;

  const isBranded = async () => {
    try {
      await access(executablePath);
      if ((await readFile(pathFile, "utf8")).trim() !== relativeExecutable) return false;
    } catch {
      return false;
    }
    for (const key of macOSBundleNameKeys) {
      if ((await readBundleInfoValue(plistPath, key)) !== productName) return false;
    }
    if ((await readBundleInfoValue(plistPath, "CFBundleIdentifier")) !== macOSBundleId) return false;
    if (hasSourceIcon && sourceIconPath) {
      if ((await readBundleInfoValue(plistPath, "CFBundleIconFile")) !== macOSIconFile) return false;
      if (!(await fileExists(appIconPath)) || (await fileExists(oldElectronIconPath))) return false;
      try {
        const [sourceStat, iconStat] = await Promise.all([stat(sourceIconPath), stat(appIconPath)]);
        if (sourceStat.mtimeMs > iconStat.mtimeMs) return false;
      } catch {
        return false;
      }
    }
    return true;
  };
  if (await isBranded()) return;

  const sourceBundlePath = path.join(distDirectory, path.dirname(path.dirname(path.dirname(executable))));
  const sourceExecutablePath = path.join(distDirectory, executable);
  try {
    await access(sourceExecutablePath);
  } catch {
    throw new Error(`The Electron runtime bundle is incomplete: ${sourceExecutablePath} is missing. Delete node_modules/electron and run \`npm run setup\`.`);
  }
  await rm(bundlePath, { recursive: true, force: true });
  await cp(sourceBundlePath, bundlePath, { recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE });
  await rename(path.join(bundlePath, "Contents", "MacOS", path.basename(executable)), executablePath);
  for (const key of macOSBundleNameKeys) {
    await setBundleInfoValue(plistPath, key, productName);
  }
  await setBundleInfoValue(plistPath, "CFBundleIdentifier", macOSBundleId);
  if (hasSourceIcon && sourceIconPath) {
    await mkdir(resourcesPath, { recursive: true });
    await buildIcnsFromPng(sourceIconPath, appIconPath);
    await rm(oldElectronIconPath, { force: true });
    await setBundleInfoValue(plistPath, "CFBundleIconFile", macOSIconFile);
    const now = new Date();
    await utimes(bundlePath, now, now).catch(() => undefined);
    // Refresh LaunchServices so Stage Manager and Finder drop any cached Electron icon immediately.
    await execFileAsync(lsregisterPath, ["-f", bundlePath]).catch(() => undefined);
  }
  await writeFile(pathFile, relativeExecutable);
}

export function electronCacheRoot(environment = process.env, homeDir = os.homedir(), platform = process.platform) {
  if (environment.electron_config_cache) return environment.electron_config_cache;
  if (platform === "win32") {
    return path.join(environment.LOCALAPPDATA || path.join(homeDir, "AppData", "Local"), "electron", "Cache");
  }
  if (platform === "darwin") return path.join(homeDir, "Library", "Caches", "electron");
  return path.join(environment.XDG_CACHE_HOME || path.join(homeDir, ".cache"), "electron");
}

async function findCachedArchive(rootPath, fileName) {
  if (!rootPath) return null;
  const pending = [rootPath];
  while (pending.length > 0) {
    const current = pending.pop();
    let entries = [];
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const entryPath = path.join(current, entry.name);
      if (entry.isFile() && entry.name === fileName) return entryPath;
      if (entry.isDirectory()) pending.push(entryPath);
    }
  }
  return null;
}

function systemUnzipCommand(archivePath, distPath, platform = process.platform) {
  if (platform === "darwin") return ["ditto", ["-x", "-k", archivePath, distPath]];
  if (platform === "win32") return ["tar.exe", ["-xf", archivePath, "-C", distPath]];
  return ["unzip", ["-q", "-o", archivePath, "-d", distPath]];
}

async function extractElectronArchive(archive, stagedDist, {
  absoluteAppDirectory,
  electronDirectory,
  executable,
  platform,
  retryOptions,
}) {
  try {
    const electronRequire = createRequire(path.join(electronDirectory, "package.json"));
    let extractModule;
    try {
      extractModule = await import(pathToFileURL(electronRequire.resolve("@electron-internal/extract-zip")).href);
    } catch {
      const appRequire = createRequire(path.join(absoluteAppDirectory, "package.json"));
      extractModule = await import(pathToFileURL(appRequire.resolve("@electron-internal/extract-zip")).href);
    }
    await extractModule.extract(archive, { dir: stagedDist });
    await access(path.join(stagedDist, executable));
    return;
  } catch {
    // Electron <= 42.3 / Node 24 extract-zip can be unavailable or stall cleanly; fall back to OS archive tools.
  }

  await rmWithRetry(stagedDist, { recursive: true, force: true }, retryOptions).catch(() => undefined);
  await mkdir(stagedDist, { recursive: true });
  const [unzipCommand, unzipArgs] = systemUnzipCommand(archive, stagedDist, platform);
  await run(unzipCommand, unzipArgs, { stdio: ["ignore", "inherit", "pipe"] });
}

export function electronRuntimeDetails({ version, platform = process.platform, arch = process.arch }) {
  const normalizedPlatform = platform === "mas" ? "mas" : platform;
  const fileName = `electron-v${version}-${normalizedPlatform}-${arch}.zip`;
  const executable = normalizedPlatform === "darwin" || normalizedPlatform === "mas"
    ? "Electron.app/Contents/MacOS/Electron"
    : normalizedPlatform === "win32"
      ? "electron.exe"
      : "electron";
  return { fileName, executable };
}

export function electronDownloadUrls(version, fileName, configuredMirror = process.env.ELECTRON_MIRROR) {
  const mirrors = configuredMirror ? [configuredMirror, ...defaultMirrors] : defaultMirrors;
  return [...new Set(mirrors.map((mirror) => {
    const base = mirror.endsWith("/") ? mirror : `${mirror}/`;
    return base.includes("github.com/electron/electron/releases/download")
      ? `${base}v${version}/${fileName}`
      : `${base}${version}/${fileName}`;
  }))];
}

async function sha256(file) {
  const hash = createHash("sha256");
  await new Promise((resolve, reject) => {
    createReadStream(file).on("data", (chunk) => hash.update(chunk)).once("error", reject).once("end", resolve);
  });
  return hash.digest("hex");
}

async function runtimeReady(electronDirectory, expectedExecutables, expectedVersion) {
  try {
    const [storedPath, storedVersion] = await Promise.all([
      readFile(path.join(electronDirectory, "path.txt"), "utf8"),
      readFile(path.join(electronDirectory, "dist", "version"), "utf8"),
    ]);
    if (!expectedExecutables.includes(storedPath) || storedVersion.trim().replace(/^v/, "") !== expectedVersion) return false;
    await access(path.join(electronDirectory, "dist", storedPath));
    return true;
  } catch {
    return false;
  }
}

async function removeStaleStagingDirectories(electronDirectory, now = Date.now()) {
  const entries = await readdir(electronDirectory, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith(".agent-recall-electron-")) continue;
    const entryPath = path.join(electronDirectory, entry.name);
    try {
      const metadata = await stat(entryPath);
      if (now - metadata.mtimeMs < staleStagingAgeMs) continue;
      await rm(entryPath, { recursive: true, force: true });
    } catch (error) {
      // Another startup may still own or have already removed this staging directory.
      if (!staleCleanupRaceCodes.has(error?.code)) throw error;
    }
  }
}

async function downloadWithSystemTrust(urls, destination) {
  const curl = process.platform === "win32" ? "curl.exe" : "curl";
  const errors = [];
  for (const url of urls) {
    try {
      process.stdout.write(`Downloading Electron runtime from ${new URL(url).host}...\n`);
      await run(curl, [
        "--fail",
        "--location",
        "--proto", "=https",
        "--proto-redir", "=https",
        "--retry", "2",
        "--connect-timeout", "20",
        "--output", destination,
        url,
      ], {
        stdio: ["ignore", "inherit", "pipe"],
      });
      return;
    } catch (error) {
      errors.push(`${new URL(url).host}: ${error.message}`);
    }
  }
  throw new Error(`Electron runtime download failed. ${errors.join(" | ")}`);
}

export async function ensureElectronRuntime(appDirectory, options = {}) {
  const absoluteAppDirectory = path.resolve(appDirectory);
  let applicationPackage;
  try {
    applicationPackage = JSON.parse(await readFile(path.join(absoluteAppDirectory, "package.json"), "utf8"));
  } catch {
    throw new Error(`Electron application package was not found at ${absoluteAppDirectory}.`);
  }
  if (!supportedPackageNames.has(applicationPackage.name)) {
    throw new Error(`Unsupported Electron application package: ${applicationPackage.name ?? "unknown"}.`);
  }
  const electronDirectory = path.join(absoluteAppDirectory, "node_modules", "electron");
  let packageJson;
  let checksums;
  try {
    [packageJson, checksums] = await Promise.all([
      readFile(path.join(electronDirectory, "package.json"), "utf8").then(JSON.parse),
      readFile(path.join(electronDirectory, "checksums.json"), "utf8").then(JSON.parse),
    ]);
  } catch (error) {
    if (error?.code === "ENOENT") {
      throw new Error("Electron dependencies are missing. Run `npm run setup` from the repository root.");
    }
    throw error;
  }
  const runtimePlatform = options.platform ?? process.platform;
  const runtimeArch = options.arch ?? process.arch;
  const runtimeEnv = options.env ?? process.env;
  const runtimeHome = options.homeDir ?? os.homedir();
  const { fileName, executable } = electronRuntimeDetails({
    version: packageJson.version,
    platform: runtimePlatform,
    arch: runtimeArch,
  });
  const developmentBundle = {
    absoluteAppDirectory,
    electronDirectory,
    executable,
    productName: applicationPackage.productName,
    platform: runtimePlatform,
  };
  const brandedExecutable = typeof applicationPackage.productName === "string"
    ? developmentExecutable(runtimePlatform, applicationPackage.productName)
    : null;
  const expectedExecutables = [executable, brandedExecutable].filter(Boolean);
  await removeStaleStagingDirectories(electronDirectory);
  if (await runtimeReady(electronDirectory, expectedExecutables, packageJson.version)) {
    await ensureDevelopmentBundle(developmentBundle);
    return;
  }

  const expectedChecksum = checksums[fileName];
  if (!expectedChecksum) throw new Error(`Electron checksum is unavailable for ${fileName}.`);
  const temporaryDirectory = await mkdtemp(path.join(electronDirectory, ".agent-recall-electron-"));
  const archive = path.join(temporaryDirectory, fileName);
  const stagedDist = path.join(temporaryDirectory, "dist");
  const backupDist = path.join(temporaryDirectory, "previous-dist");
  const retryOptions = {
    maxRetries: options.maxRetries,
    retryDelayMs: options.retryDelayMs,
    renameImpl: options.renameImpl,
    rmImpl: options.rmImpl,
  };
  try {
    if (options.download) {
      await options.download(electronDownloadUrls(packageJson.version, fileName, runtimeEnv.ELECTRON_MIRROR), archive);
    } else {
      const cachedArchive = await findCachedArchive(electronCacheRoot(runtimeEnv, runtimeHome, runtimePlatform), fileName);
      if (cachedArchive && (await sha256(cachedArchive)) === expectedChecksum) {
        await copyFile(cachedArchive, archive);
      } else {
        await downloadWithSystemTrust(electronDownloadUrls(packageJson.version, fileName, runtimeEnv.ELECTRON_MIRROR), archive);
      }
    }
    const actualChecksum = await sha256(archive);
    if (actualChecksum !== expectedChecksum) {
      throw new Error(`Electron checksum mismatch for ${fileName}.`);
    }
    if (options.extract) {
      await options.extract(archive, { dir: stagedDist });
    } else {
      await extractElectronArchive(archive, stagedDist, {
        absoluteAppDirectory,
        electronDirectory,
        executable,
        platform: runtimePlatform,
        retryOptions,
      });
    }
    await access(path.join(stagedDist, executable));

    const currentDist = path.join(electronDirectory, "dist");
    let hadCurrentDist = false;
    try {
      await renameWithRetry(currentDist, backupDist, retryOptions);
      hadCurrentDist = true;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    try {
      await renameWithRetry(stagedDist, currentDist, retryOptions);
      await writeFile(path.join(electronDirectory, "path.txt"), executable);
      if (!(await runtimeReady(electronDirectory, expectedExecutables, packageJson.version))) {
        throw new Error("Electron runtime validation failed after installation.");
      }
      await rmWithRetry(backupDist, { recursive: true, force: true }, retryOptions);
    } catch (error) {
      await rmWithRetry(currentDist, { recursive: true, force: true }, retryOptions).catch(() => undefined);
      if (hadCurrentDist) await renameWithRetry(backupDist, currentDist, retryOptions).catch(() => undefined);
      throw error;
    }
  } finally {
    // A transient AV scan lock on the staging container should not fail an already-installed runtime.
    await rmWithRetry(temporaryDirectory, { recursive: true, force: true }, retryOptions).catch(() => undefined);
  }
  await ensureDevelopmentBundle(developmentBundle);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  ensureElectronRuntime(process.argv[2]).catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
