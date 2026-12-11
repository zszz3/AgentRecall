# Automation development

Runtime, Agent and Eval are removed ([ADR 0034](../../../../docs/adr/0034-remove-runtime-agent-eval.md)). This vendored engine now serves the MCP Gateway: the MCP client, built-in MCP servers, and the AgentHub that holds the MCP server list and the local MCP bridge. Read the [MCP spec](../../../../docs/spec/mcp.md) before changing them.

- Keep `src/automation/contracts.ts` as the stable seam for main-process consumers. Do not import engine internals from the renderer outside the MCP page it already hosts.
- Delete engine code once no production entry point reaches it; `npm run typecheck` runs the reachability check.
- Do not reintroduce Runtime execution, Agent configuration or Eval entry points without a new decision record. Historical `runtime_*` and `evaluation_*` tables stay readable; never drop or rewrite them in a migration.
- Use synthetic MCP servers and fixtures for targeted checks. Real provider credentials and personal session or configuration directories are not test fixtures.
