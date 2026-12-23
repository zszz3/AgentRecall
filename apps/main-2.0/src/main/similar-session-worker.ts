import { parentPort, workerData } from "node:worker_threads";
import { Tokenizer } from "@huggingface/tokenizers";
import { env, InferenceSession, Tensor } from "onnxruntime-web";
import { indexQuestions, similarSessions, type QuestionEncoder } from "../core/sqlite/similar-sessions";
import type { SimilarWorkerRequest } from "../shared/ipc/similar-sessions";
import { connectSqliteDatabase } from "./services/sqlite-storage";
import { encoderVersion, readBge } from "./services/bge-model";

const port = parentPort;
if (!port) throw new Error("Missing similar search port");
const data = workerData as { connectionUrl: string; directory: string };
let encoder: Promise<QuestionEncoder> | undefined;

async function loadEncoder(): Promise<QuestionEncoder> {
  const [vocabulary, config, weights, runtime] = await readBge(data.directory);
  const tokenizer = new Tokenizer(JSON.parse(vocabulary.toString()), JSON.parse(config.toString()));
  env.wasm.numThreads = 1;
  env.wasm.wasmPaths = { mjs: new URL("./ort-wasm-simd-threaded.mjs", import.meta.url).href };
  env.wasm.wasmBinary = runtime;
  const session = await InferenceSession.create(weights, {
    executionProviders: ["wasm"], enableCpuMemArena: false, enableMemPattern: false,
  });
  return {
    version: encoderVersion,
    async encode(text, query) {
      const { ids } = tokenizer.encode(query ? `为这个句子生成表示以用于检索相关文章：${text}` : text);
      const input = ids.length > 512 ? ids.slice(0, 256).concat(ids.slice(-256)) : ids;
      const tensor = (values: BigInt64Array) => new Tensor("int64", values, [1, input.length]);
      const { last_hidden_state: hidden } = await session.run({
        input_ids: tensor(BigInt64Array.from(input, BigInt)),
        attention_mask: tensor(new BigInt64Array(input.length).fill(1n)),
        token_type_ids: tensor(new BigInt64Array(input.length)),
      });
      if (!(hidden.data instanceof Float32Array) || hidden.dims[2] !== 512) throw new Error("Unexpected BGE output");
      const cls = hidden.data.subarray(0, 512);
      const scale = 127 / Math.max(...cls.map(Math.abs));
      if (!Number.isFinite(scale) || scale <= 0) throw new Error("Invalid BGE vector");
      const vector = Int8Array.from(cls, value => Math.round(value * scale));
      return { vector, norm: Math.hypot(...vector) };
    },
  };
}

function loadOnce(): Promise<QuestionEncoder> {
  encoder ??= loadEncoder().catch((error: unknown) => {
    encoder = undefined;
    throw error;
  });
  return encoder;
}

// The main process sends one request at a time and waits for its reply.
port.on("message", async (request: SimilarWorkerRequest) => {
  const database = connectSqliteDatabase(data.connectionUrl, { cacheSizeKiB: 4000 });
  try {
    const result = request.type === "index"
      ? await indexQuestions(database, encoderVersion, loadOnce, request.limit, request.previous)
      : await similarSessions(database, request.request, request.semantic ? await loadOnce() : null);
    port.postMessage({ result });
  } catch (error) {
    port.postMessage({ error: error instanceof Error ? error.message : String(error) });
  } finally {
    await database.close();
  }
});
