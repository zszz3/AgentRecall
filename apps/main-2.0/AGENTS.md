# Desktop application development (`apps/main-2.0`)

`apps/main-2.0` is the unified AgentRecall 2.0 Electron application (`agent-recall`). Inherit the root and apps-level instructions.

- Session changes follow the [session indexing spec](../../docs/spec/session-indexing.md). Await SQLite store operations before publishing their results.
- Team changes follow the [team asset spec](../../docs/spec/team-assets.md). Headless formats, configuration and file ownership belong in workspace-core; native confirmation, window ownership and desktop operation lifetimes belong in main-process services.
- Keep IPC schemas, handlers, preload and renderer types aligned. Closing a window must dispose its pending previews and operations; UI selection never authorizes a different upload snapshot.
- Changes under `src/automation` follow the [automation instructions](src/automation/AGENTS.md).
- Run focused tests from this app. Native processes, databases and ports started for tests must be isolated and stopped before completion.

## Additional module reading

- Desktop wiring and updates: [main rules](src/main/AGENTS.md) and [lifecycle spec](../../docs/spec/desktop-lifecycle.md).
- Page interaction and asynchronous state: [renderer rules](src/renderer/AGENTS.md).
- MCP, managed Skills and Memory: read their entries in the [spec index](../../docs/spec/README.md) before changing the owning service.
