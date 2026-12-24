# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

Also read `AGENTS.md` — it holds the binding rules for release notes, merge/versioning, and safe test practices. This file covers commands and architecture.

Read the applicable directory's AGENTS.md before editing. Current contracts are indexed in [docs/spec/README.md](docs/spec/README.md); architectural decisions are indexed in [docs/adr/README.md](docs/adr/README.md). Documentation maintenance follows [docs/AGENTS.md](docs/AGENTS.md). Commands and validation policy are maintained in [CONTRIBUTING.md](CONTRIBUTING.md).

## Commands

```bash
npm run setup                # checks the Windows dev terminal, npm ci for apps/main-2.0, prepares and validates Electron
npm run dev                  # start desktop app from source
npm test                     # test:repo + apps/main-2.0 test
npm run typecheck            # tsc --noEmit + check:dead-code in apps/main-2.0
npm run release-note:check   # MUST pass before opening an MR
npm run package:smoke        # build + isolated tarball-install smoke
```

Per-app work is faster scoped:

```bash
npm --prefix apps/main-2.0 test        # vitest run && npm run test:scripts && npm run test:cli
cd apps/main-2.0 && npx vitest run src/core/sqlite/database.test.ts   # single file
cd apps/main-2.0 && npx vitest run -t "applies migrations idempotently"   # single test by name
cd apps/main-2.0 && npx vitest         # watch mode
```

Notes:

- **`npm install` alone is not enough.** `scripts/setup-app.mjs` runs `npm ci --prefix apps/main-2.0` with `AGENT_RECALL_SKIP_STATUSLINE_INSTALL=1` (so postinstall does not write into your real `~/.claude`), then `scripts/ensure-electron-runtime.mjs` prepares the Electron binary (GitHub download with an npmmirror fallback; `ELECTRON_MIRROR` overrides) and setup runs `electron --version` to validate it.
- **Windows**: `setup` and `predev` run `scripts/windows-dev-environment.mjs`, which rejects low-integrity (sandboxed) terminals and checkouts carrying a low-integrity label and prints the fix (`icacls "<root>" /setintegritylevel "(OI)(CI)medium"`). Use a normal terminal.
- **There is no ESLint/Prettier/Biome/editorconfig.** `tsc --noEmit` + `scripts/check-source-entrypoints.mjs` + `scripts/*.test.mjs` are the static gates; match surrounding style by hand.
- CI (`.github/workflows/quality-check.yml`): a Linux preflight plans affected checks, runs `release-notes check-range` and `test:repo`; affected desktop changes then run on ubuntu/macos/windows: `setup` → full app `test` (Linux) or `test:scripts` + `test:cli` (mac/Windows, plus focused Windows vitest files) → `typecheck` + `package-smoke`.

## Repository layout

`apps/main-2.0` (`agent-recall` 2.0) is the single unified desktop Electron application and CLI package (see [ADR 0027](docs/adr/0027-unified-v2-product.md) and [ADR 0029](docs/adr/0029-unified-cli-in-main-package.md)). It ships both `agent-recall` and `agentrecall` commands from `bin/agent-recall.cjs`, bundles `src/cli/` + `packages/workspace-core/` into `out/cli/index.js`, and owns the repository's single `package-lock.json`.

Releases tag `vX.Y.Z` (starting at `v2.0.0`) and publish to GitHub's repository-wide `Latest` release (`releases/latest/download/agent-recall.tgz` and `update.json`). On-disk storage keeps using `<appData>/agent-recall-v2` and `~/.agent-recall-v2`, so existing local SQLite data carries over; legacy files in `<appData>/AgentRecall` stay untouched (see `AGENTS.md`).

## Desktop architecture (`apps/main-2.0`)

Electron 42 + React 19 + TypeScript 5.7, pure ESM, built by `electron-vite`. Node ≥ 22.13.

- **No path aliases.** Every import is relative (`../../core/...`). Don't introduce `@/`-style aliases.
- **`src/core/`** — Electron-free domain logic: session loaders, the SQLite store (`src/core/sqlite/`; browser-safe storage types in `src/core/storage/types.ts`), indexing, migration, SSH/WSL sync, Supabase sync, skills, quota, provider config, platform helpers.
- **`src/main/`** — Electron wiring: `index.ts` (startup & lifecycle coordinator), `main/desktop/` (windows, tray, Dynamic Island overlay, quick search, native dialogs), `main/ipc/` (contract & domain IPC registrars), `main/services/` (injectable, unit-testable service classes).
- **`src/preload/index.ts`** — builds one flat `api` object from per-domain factories, then `contextBridge.exposeInMainWorld("sessionSearch", api)` and `export type SessionSearchApi = typeof api`.
- **`src/shared/ipc/`** — zod-validated channel contracts. `defineIpcRequest(channel, argsTuple)` + `registerIpcHandler(ipc, contract, handler)`.
- **Three renderer windows**: `index.html` (main), `quick-search.html` (global-shortcut palette), and `island.html` (Dynamic Island overlay), declared as rollup inputs in `electron.vite.config.ts`.
- **DB discovery for out-of-process tools**: the desktop app writes `sqlite:<path>` to the pointer file `~/.agent-recall-v2/database-url` (`src/main/index.ts`). `resolveDatabaseUrl` in `src/core/app-paths.ts` checks `AGENT_RECALL_DATABASE_URL` first, then the pointer; `bin/agent-recall-mcp.mjs` re-implements that resolution so it runs without a build step.
- **`bin/*.cjs` are dependency-free CommonJS with no build output** (launcher, self-updater and update client, uninstall, macOS launcher install, statusline, session-sync and skill-usage hooks, MCP setup, headless session-backend client). `openviking-memory-hook.cjs` and `openviking-opencode-plugin.mjs` are no-op stubs left for retired memory hooks, which `remove-legacy-memory-hooks.cjs` deletes. Scripts that touch user config honor `AGENT_RECALL_TEST_HOME` so tests never touch real user config.
- **MCP bundle**: `npm run build:mcp` (esbuild → `out/mcp/`) bundles typed `src/core` code for the standalone `bin/agent-recall-mcp.mjs` and `bin/agent-recall-skill-mcp.mjs` entrypoints.
- **`src/automation/`** is a vendored upstream engine kept for the MCP Gateway (~175 files; provenance in `upstream-manifest.json`). `src/automation/contracts.ts` is the declared stable seam.
- **Data layer**: local SQLite via `node:sqlite` ([ADR 0033](docs/adr/0033-single-engine-sqlite-storage.md)). `src/main/services/sqlite-storage.ts` resolves `<userData>/agent-recall.sqlite` (`resolveSqliteDatabasePath`), opens it with migrations (`openInitializedSqliteDatabase`), and connects `sqlite:` URLs (`connectSqliteDatabase`); the desktop session backend opens it in `src/main/session-backend-core.ts`. `src/core/sqlite/database.ts` (`SqliteDatabase`) sets WAL, `synchronous=NORMAL`, `foreign_keys=ON`, `busy_timeout`, `temp_store=MEMORY` and applies migrations tracked in `schema_migrations`. `src/core/sqlite/schema.ts` holds `SQLITE_MIGRATIONS` — **numbered, append-only; never edit an existing migration**. Tests use `createInMemoryStore()` (`src/core/sqlite/test-session-store.ts`) or `SqliteDatabase.open(":memory:", { migrations: SQLITE_MIGRATIONS })`.

## Test conventions

- Vitest tests are **always colocated** as `<module>.test.ts(x)` next to the source. `environment: "node"` globally; DOM tests opt in with `// @vitest-environment happy-dom`.
- `scripts/*.test.mjs` run via plain `node:test` + `node:assert/strict` (`npm run test:scripts`).
- Repo-level `scripts/*.test.mjs` enforce monorepo invariants (`npm run test:repo`).

## Before opening an MR

Every branch adds **exactly one** `.release-notes/<branch-slug>.md`: one `#` title and at least one bullet under `## 新增功能` or `## Bug 修复`. Run `npm run release-note:check`.
