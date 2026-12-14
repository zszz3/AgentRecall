import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

const revision = "75c43b069aac4d136ba6bc1122f995fedcfd2781";
export const encoderVersion = `bge-small-zh:${revision}:cls-head-tail-int8-v1`;
const files = [
  { name: "tokenizer.json", size: 439125, digest: "48cea5d44424912a6fd1ea647bf4fe50b55ab8b1e5879c3275f80e339e8fae26" },
  { name: "tokenizer_config.json", size: 367, digest: "e6f3b96db926a37d4039995fbf5ad17de158dfb8f6343d607e4dbaad18d75f5a" },
  { name: "model_quantized.onnx", size: 24010842, digest: "15b717c382bcb518ba457b93ea6850ede7f4f1cd8937454aa06972366cd19bcc" },
];

function verify(bytes: Uint8Array, file: typeof files[number]): void {
  if (bytes.length !== file.size || createHash("sha256").update(bytes).digest("hex") !== file.digest) {
    throw new Error(`BGE integrity check failed: ${file.name}`);
  }
}

export async function installBge(directory: string, signal: AbortSignal): Promise<void> {
  await mkdir(directory, { recursive: true });
  const staging = await mkdtemp(join(directory, "download-"));
  try {
    for (const file of files) {
      const path = file.name.endsWith(".onnx") ? `onnx/${file.name}` : file.name;
      const response = await fetch(`https://huggingface.co/Xenova/bge-small-zh-v1.5/resolve/${revision}/${path}`, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(300_000)]),
      });
      if (!response.ok || !response.body) {
        await response.body?.cancel();
        throw new Error(`BGE download failed: HTTP ${response.status}`);
      }
      const bytes = new Uint8Array(file.size);
      let offset = 0;
      for await (const chunk of response.body) {
        if (offset + chunk.length > file.size) throw new Error(`BGE download too large: ${file.name}`);
        bytes.set(chunk, offset);
        offset += chunk.length;
      }
      verify(bytes.subarray(0, offset), file);
      await writeFile(join(staging, file.name), bytes, { signal });
    }
    signal.throwIfAborted();
    await rename(staging, join(directory, revision));
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

export async function readBge(directory: string): Promise<Buffer[]> {
  return Promise.all(files.map(async file => {
    const bytes = await readFile(join(directory, revision, file.name));
    verify(bytes, file);
    return bytes;
  }));
}

export async function hasBge(directory: string): Promise<boolean> {
  try {
    return (await stat(join(directory, revision))).isDirectory();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}
