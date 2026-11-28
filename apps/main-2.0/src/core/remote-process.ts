import { execFile, spawn, type ChildProcess, type ExecFileOptions } from "node:child_process";
import { buildWslProcessSpec } from "./wsl";
import type { SessionEnvironment } from "./types";
import { formatRemoteCollectionError, formatRemoteSyncProcessError } from "./remote-process-error";

export interface RemoteProcessSpec {
  command: string;
  args: string[];
}

export const REMOTE_PROCESS_EXEC_OPTIONS = {
  maxBuffer: 128 * 1024 * 1024,
  timeout: 90_000,
  windowsHide: true,
} satisfies ExecFileOptions;

type RemoteProcessOptions = ExecFileOptions & { redactOutput?: boolean };

export function buildRemoteProcessSpec(environment: SessionEnvironment, remoteCommand: string): RemoteProcessSpec {
  if (environment.kind !== "wsl") throw new Error("WSL process execution requires a WSL environment.");
  return buildWslProcessSpec(environment.wslDistribution ?? "", remoteCommand);
}

export async function runRemoteCommand(
  environment: SessionEnvironment,
  remoteCommand: string,
  options: RemoteProcessOptions = REMOTE_PROCESS_EXEC_OPTIONS,
): Promise<string> {
  const spec = buildRemoteProcessSpec(environment, remoteCommand);
  return new Promise((resolve, reject) => {
    const { redactOutput: _redactOutput, ...execOptions } = options;
    execFile(spec.command, spec.args, { windowsHide: true, ...execOptions }, (error, stdout, stderr) => {
      if (error) {
        reject(new Error(formatRemoteProcessError(error, stdout, stderr, options)));
        return;
      }
      resolve(toText(stdout));
    });
  });
}

export async function runRemoteCommandWithInput(
  environment: SessionEnvironment,
  remoteCommand: string,
  input: string,
  options: RemoteProcessOptions = REMOTE_PROCESS_EXEC_OPTIONS,
): Promise<string> {
  const spec = buildRemoteProcessSpec(environment, remoteCommand);
  return new Promise((resolve, reject) => {
    const { redactOutput: _redactOutput, ...execOptions } = options;
    const child = execFile(spec.command, spec.args, { windowsHide: true, ...execOptions }, (error, stdout, stderr) => {
      if (error) {
        reject(new Error(formatRemoteProcessError(error, stdout, stderr, options)));
        return;
      }
      resolve(toText(stdout));
    });
    child.stdin?.end(input);
  });
}

export function spawnRemoteCommand(
  environment: SessionEnvironment,
  remoteCommand: string,
): ChildProcess {
  const spec = buildRemoteProcessSpec(environment, remoteCommand);
  return spawn(spec.command, spec.args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
}

function formatRemoteProcessError(error: Error, stdout: string | Buffer, stderr: string | Buffer, options: RemoteProcessOptions): string {
  const limits = {
    timeout: options.timeout ?? REMOTE_PROCESS_EXEC_OPTIONS.timeout,
    maxBuffer: options.maxBuffer ?? REMOTE_PROCESS_EXEC_OPTIONS.maxBuffer,
  };
  if (options.redactOutput) {
    return formatRemoteCollectionError(error, Buffer.byteLength(stdout) + Buffer.byteLength(stderr), limits, "WSL");
  }
  return formatRemoteSyncProcessError(error, toText(stdout), toText(stderr), limits, "WSL");
}

function toText(value: string | Buffer | undefined): string {
  return Buffer.isBuffer(value) ? value.toString("utf8") : value ?? "";
}
