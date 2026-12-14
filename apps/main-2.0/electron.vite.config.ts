import { defineConfig, externalizeDepsPlugin } from "electron-vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { resolve } from "node:path";
import { readFileSync } from "node:fs";

// electron-vite launches Electron with this process's environment. Terminals hosted by
// Electron-based tools can leak ELECTRON_RUN_AS_NODE=1, which would start the app as plain Node.
delete process.env.ELECTRON_RUN_AS_NODE;

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin(), {
      name: "semantic-search-cpu-runtime",
      buildStart() {
        this.emitFile({ type: "asset", fileName: "tokenizers-LICENSE.txt", source: readFileSync(resolve("node_modules/@huggingface/tokenizers/LICENSE")) });
        for (const fileName of ["ort-wasm-simd-threaded.mjs", "ort-wasm-simd-threaded.wasm"]) {
          this.emitFile({ type: "asset", fileName, source: readFileSync(resolve("node_modules/onnxruntime-web/dist", fileName)) });
        }
      },
    }],
    resolve: { alias: { "@agentrecall/workspace-core": resolve("../../packages/workspace-core/src/index.ts") } },
    build: {
      rollupOptions: {
        input: {
          index: resolve("src/main/index.ts"),
          "live-session-worker": resolve("src/main/live-session-worker.ts"),
          "session-stats-worker": resolve("src/main/session-stats-worker.ts"),
          "session-index-worker": resolve("src/main/session-index-worker.ts"),
          "similar-session-worker": resolve("src/main/similar-session-worker.ts"),
          "session-backend-entry": resolve("src/main/session-backend-entry.ts"),
          "team-session-download-worker": resolve("src/main/team-session-download-worker.ts"),
        },
      },
    },
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
  },
  renderer: {
    plugins: [react(), tailwindcss()],
    // Browser-safe workspace schemas share the app's validator instead of
    // bundling the workspace root's second copy of Zod.
    resolve: { dedupe: ["zod"] },
    build: {
      minify: "esbuild",
      rollupOptions: {
        input: {
          index: resolve("src/renderer/index.html"),
          "quick-search": resolve("src/renderer/quick-search.html"),
          island: resolve("src/renderer/island.html"),
        },
      },
    },
  },
});
