import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WorkspaceService } from "@agentrecall/workspace-core";
import { TeamWorkspaceService } from "./team-workspace-service";
import { KnowledgeSearchService } from "./knowledge-search-service";

let root: string, workspace: WorkspaceService, team: TeamWorkspaceService, service: KnowledgeSearchService;
const localSearch = vi.fn(async () => [{ sessionKey: "codex:test", title: "history" }]);
const localRead = vi.fn(async () => ({ messages: [{ content: "history" }] }));
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "knowledge-search-"));
  workspace = new WorkspaceService(root); await workspace.store.initialize();
  await workspace.addTeam({ id: "team", repository: "https://github.com/example/assets" }); await workspace.setTeamEnabled(true);
  team = new TeamWorkspaceService(root, { chooseFolder: async () => null, confirm: async () => false, saveFile: async () => false });
  service = new KnowledgeSearchService({ workspace, team: () => team, localSearch, localRead });
});
afterEach(async () => { await team.close(); vi.restoreAllMocks(); vi.clearAllMocks(); await fs.rm(root, { recursive: true, force: true }); });
it("searches local Sessions without reading them", async () => {
  expect(await service.searchSessions({ query: "retry" })).toEqual([{ sessionKey: "codex:test", title: "history" }]);
  expect(localSearch).toHaveBeenCalledWith(expect.objectContaining({ query: "retry" }));
  expect(localRead).not.toHaveBeenCalled();
});
it("reads a local Session from the Turn reported by a search hit", async () => {
  await service.getSession({ sessionKey: "codex:test", turnIndex: 4, maxMessages: 6, indexVersion: "version" });
  expect(localRead).toHaveBeenCalledWith({ sessionKey: "codex:test", offset: 0, maxMessages: 6, turnIndex: 4, indexVersion: "version" });
  await expect(service.getSession({ sessionKey: "shared:team", indexVersion: "version" })).rejects.toThrow("indexVersion");
});
it("team session hits retain scoped references and read turns locally; changed teams invalidate references", async () => {
  const request = vi.spyOn(team, "request").mockResolvedValue({ ok: true, data: { kind: "session-list", value: { page: 1, hasMore: false, items: [{ id: 7, title: "Shared", source: "codex-cli", author: "member", createdAt: "", digest: "a".repeat(64), bytes: 12, canWithdraw: false, match: { record: 0, turnId: "turn", turnIndex: 3, offset: 0, snippet: "retry" } }] } } });
  const result = await service.searchSessions({ query: "retry", scope: "team", teamId: "team" }) as { items: Array<{ sessionKey: string }> };
  expect(request).toHaveBeenCalledWith(-1, expect.objectContaining({ action: "session-list", mode: "turns", includeTools: false }));
  request.mockResolvedValue({ ok: true, data: { kind: "session-turns", value: { turns: [], offset: 0, hasMore: false } } });
  await service.getSession({ sessionKey: result.items[0]!.sessionKey });
  expect(request).toHaveBeenLastCalledWith(-1, expect.objectContaining({ action: "session-turns", id: 7, record: 0 }));
  request.mockResolvedValue({ ok: true, data: { kind: "session-turn", value: null } });
  await service.getSession({ sessionKey: result.items[0]!.sessionKey, turnId: "turn" });
  expect(request).toHaveBeenLastCalledWith(-1, expect.objectContaining({ action: "session-turn", turnId: "turn" }));
  expect(localSearch).not.toHaveBeenCalled(); expect(localRead).not.toHaveBeenCalled();
  await workspace.store.update(config => ({ ...config, teams: config.teams.map(item => ({ ...item, repository: "https://github.com/example/other" })) }));
  await expect(service.getSession({ sessionKey: result.items[0]!.sessionKey })).rejects.toThrow("已改变");
});
it("rejects oversized complete replies", async () => {
  const overhead = Buffer.byteLength(JSON.stringify({ messages: [{ content: "" }] }));
  localRead.mockResolvedValueOnce({ messages: [{ content: "a".repeat(1024 * 1024 - overhead) }] });
  await expect(service.getSession({ sessionKey: "codex:test" })).resolves.toHaveProperty("messages");
  localRead.mockResolvedValueOnce({ messages: [{ content: "a".repeat(1024 * 1024 - overhead + 1) }] });
  await expect(service.getSession({ sessionKey: "codex:test" })).rejects.toThrow("1 MiB");
  localRead.mockResolvedValueOnce({ messages: [{ content: "中".repeat(400000) }] });
  await expect(service.getSession({ sessionKey: "codex:test" })).rejects.toThrow("1 MiB");
  await expect(service.getSession({ sessionKey: "shared:bad" })).rejects.toThrow();
});
