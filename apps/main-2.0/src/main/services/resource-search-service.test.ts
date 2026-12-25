import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TeamAssetService, WorkspaceService } from "@agentrecall/workspace-core";
import { ResourceSearchService } from "./resource-search-service";

let root: string, workspace: WorkspaceService, service: ResourceSearchService;
const content = "---\nname: Review\ndescription: 代码审查\n---\n检查错误 retry 与测试。\n";
const teamResources = [{ id: "review", type: "skill" as const, title: "Review", description: "代码审查", content: "检查错误 retry 与测试。" },
  { id: "guide", type: "document" as const, title: "Guide", description: "", content: "retry 端口冲突" }];
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "resource-search-"));
  await fs.mkdir(path.join(root, "skills", "review"), { recursive: true });
  await fs.writeFile(path.join(root, "skills", "review", "SKILL.md"), content);
  workspace = new WorkspaceService(path.join(root, "workspace"));
  await workspace.store.initialize();
  await workspace.addTeam({ id: "team", repository: "https://github.com/example/assets" });
  await workspace.setTeamEnabled(true);
  service = new ResourceSearchService({ workspace, skills: { libraryRoot: path.join(root, "skills"), homeDir: root } });
});
afterEach(async () => { vi.restoreAllMocks(); await fs.rm(root, { recursive: true, force: true }); });

it("finds a managed Skill and pages its content", async () => {
  expect(service.listSkills()).toEqual([{ managedId: "review", name: "Review", description: "代码审查" }]);
  expect(service.getSkill({ managedId: "review" })).toMatchObject({ managedId: "review", markdown: expect.stringContaining("retry") });
  expect(() => service.getSkill({ managedId: "missing" })).toThrow("missing");
  expect(() => service.getSkill({})).toThrow("managedId");
  const search = await service.searchResources({ query: "错误 retry" });
  expect(search.items).toHaveLength(1);
  expect(search.items[0]).not.toHaveProperty("content");
  expect(await service.searchResources({ query: "missing" })).toEqual({ items: [], nextOffset: null });
  const first = await service.getResource({ id: "review", type: "skill", maxChars: 5 });
  const rest = await service.getResource({ id: "review", type: "skill", offset: first.nextOffset! });
  expect(first.content).toHaveLength(5);
  expect(first.content + rest.content).toBe((service.getSkill({ managedId: "review" })).markdown);
});

it("team resource search uses the working copy, validates scope and never exposes config secrets", async () => {
  const read = vi.spyOn(TeamAssetService.prototype, "resourceEntries").mockResolvedValue(teamResources);
  expect((await service.searchResources({ query: "retry", scope: "team", teamId: "team", limit: 1 })).nextOffset).toBe(1);
  expect((await service.searchResources({ query: "retry", scope: "team", teamId: "team", type: "document" })).items[0]?.id).toBe("guide");
  await expect(service.searchResources({ query: "retry", scope: "team" })).rejects.toThrow("teamId");
  await expect(service.searchResources({ query: "retry", type: "environment" })).rejects.toThrow();
  await expect(service.searchResources({ query: "retry", type: "document" })).rejects.toThrow("仅包含");
  read.mockClear();
  await workspace.setTeamEnabled(false);
  await expect(service.searchResources({ query: "retry", scope: "team", teamId: "team" })).rejects.toThrow();
  expect(read).not.toHaveBeenCalled();
});

it("rejects invalid resource input", async () => {
  for (const args of [{ query: " " }, { query: "x", limit: 0 }, { query: "x", offset: -1 }, { query: "x", unknown: true }]) {
    await expect(service.searchResources(args)).rejects.toThrow();
  }
});
