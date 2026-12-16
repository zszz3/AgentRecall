import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

const revision = "75c43b069aac4d136ba6bc1122f995fedcfd2781";
export const encoderVersion = `bge-small-zh:${revision}:cls-head-tail-int8-v1`;
const model = `https://huggingface.co/Xenova/bge-small-zh-v1.5/resolve/${revision}`;
// The CPU WebAssembly runtime (11 MB) is downloaded with the model so the release package stays small for
// users who never opt in. Its version must match the bundled `onnxruntime-web` JavaScript loader.
const runtime = "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.22.0/dist";
const files = [
  { name: "tokenizer.json", url: `${model}/tokenizer.json`, size: 439125, digest: "48cea5d44424912a6fd1ea647bf4fe50b55ab8b1e5879c3275f80e339e8fae26" },
  { name: "tokenizer_config.json", url: `${model}/tokenizer_config.json`, size: 367, digest: "e6f3b96db926a37d4039995fbf5ad17de158dfb8f6343d607e4dbaad18d75f5a" },
  { name: "model_quantized.onnx", url: `${model}/onnx/model_quantized.onnx`, size: 24010842, digest: "15b717c382bcb518ba457b93ea6850ede7f4f1cd8937454aa06972366cd19bcc" },
  { name: "ort-wasm-simd-threaded.wasm", url: `${runtime}/ort-wasm-simd-threaded.wasm`, size: 11210254, digest: "71aef04959c5c1b6de461b6538e2058e306610034a85aad2742d0c7fd4533fe4" },
];

function verify(bytes: Uint8Array, file: typeof files[number]): void {
  if (bytes.length !== file.size || createHash("sha256").update(bytes).digest("hex") !== file.digest) {
    throw new Error(`BGE integrity check failed: ${file.name}`);
  }
}

/** Electron's `net.fetch` in production so downloads follow the system proxy like other main-process requests. */
export type ModelFetch = (url: string, init: { signal: AbortSignal }) => Promise<Response>;

export async function installBge(directory: string, signal: AbortSignal, fetchModel: ModelFetch): Promise<void> {
  await mkdir(directory, { recursive: true });
  const staging = await mkdtemp(join(directory, "download-"));
  try {
    for (const file of files) {
      const response = await fetchModel(file.url, {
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
