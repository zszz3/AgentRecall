// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { McpServerDefinition } from "../../../../automation/contracts";
import type { AgentMcpServer, McpServerUsage } from "../../../../shared/ipc/agent-mcp";
import type { TeamRequest } from "../../../../shared/ipc/team-workspace";
import { McpPage } from "./mcp-page";

const now = new Date().setHours(12, 0, 0, 0);
const session = { sessionKey: "pi:1", title: "Draw the map", source: "pi-desktop" as const, projectPath: "/work/app", lastAt: now, count: 3, failures: 3, spanId: "span-9", tools: ["read_media_file"] };
const denied: McpServerUsage = {
  server: "filesystem", calls: 5, failures: 4, lastUsedAt: now, sources: ["pi-desktop"], days: [{ day: new Date(now).setHours(0, 0, 0, 0), calls: 5, failures: 4 }],
  problems: [
    { key: "pathDenied", kind: "pathDenied", message: "Access denied - path outside allowed directories: /work/app/a.png not in /playground", count: 3, lastAt: now, sessions: [session] },
    { key: "toolMissing", kind: "toolMissing", message: "Unknown MCP tool: serch", count: 1, lastAt: now, sessions: [{ ...session, spanId: "span-2", count: 1 }] },
  ],
  sessions: [{ ...session, count: 5, failures: 4 }], tools: [{ name: "read_media_file", calls: 5, failures: 4 }],
};
const configured = (name: string, agent: string, args: string[] = [], extra: Partial<AgentMcpServer> = {}): AgentMcpServer => ({
  name, transport: "stdio", command: "/usr/local/bin/npx", args, url: null, envNames: [], headerNames: [], disabled: false, commandMissing: false,
  locations: [{ agent, scope: "user", project: null, file: `/home/${agent}/${name}.json`, disabled: extra.disabled ?? false, canSwitch: agent !== "Claude Code" }], ...extra,
});
const canDo = { readAt: 1, tools: [{ name: "read_media_file", description: "Read an image" }, { name: "write_file", description: "Create a file" }] };
const source = (id: string, name: string, extra: Partial<McpServerDefinition> = {}): McpServerDefinition => ({
  id, name, transport: "stdio", command: "node", args: [], env: {}, enabled: true, tools: [], disabledTools: [], status: "untested", createdAt: 1, updatedAt: 1, ...extra,
});

let container: HTMLDivElement, root: Root;
let sources: McpServerDefinition[];
const onOpenStep = vi.fn();
const api = {
  listAgentMcpServers: vi.fn(), getMcpUsage: vi.fn(), getAgentMcpTools: vi.fn(), setAgentMcpEnabled: vi.fn(), openAgentMcpFile: vi.fn(async () => undefined), revealAgentMcpFile: vi.fn(async () => undefined),
  automation: { listMcpServers: vi.fn(async () => sources), saveMcpServer: vi.fn(async (server: McpServerDefinition) => server) },
};
const teamApi = { request: vi.fn(async (_input: TeamRequest) => ({ ok: true, data: { kind: "snapshot", value: { config: { schemaVersion: 3, teamEnabled: false, defaultTeamId: null, teams: [], projects: [], directories: [] }, directories: [], busy: false } } })) };

beforeEach(() => {
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
  vi.clearAllMocks();
  sources = [source("agent-recall-session-search", "Sessions", { managed: true, tools: [{ name: "search_sessions", description: "Search", inputSchema: {} }] })];
  api.listAgentMcpServers.mockResolvedValue({
    servers: [configured("filesystem", "PI-Desktop", ["@modelcontextprotocol/server-filesystem", "/playground"]), configured("agent_recall", "Codex"), configured("agent-recall", "ZCode")], problems: [],
  });
  api.getMcpUsage.mockResolvedValue([denied]);
  api.getAgentMcpTools.mockResolvedValue(canDo);
  Object.defineProperty(window, "sessionSearch", { configurable: true, value: api });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  Reflect.deleteProperty(window, "sessionSearch");
});

async function render(active = true) {
  await act(async () => root.render(<McpPage active={active} language="en" revealLabel="Finder" onOpenStep={onOpenStep} teamApi={teamApi as never} />));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}
const rows = () => [...container.querySelectorAll(".skill-row")].map((node) => node.textContent);
async function click(label: string, selector = "button") {
  const found = [...document.querySelectorAll<HTMLElement>(selector)].find((node) => node.textContent?.trim().startsWith(label) || node.getAttribute("aria-label") === label);
  if (!found) throw new Error(`Missing ${label}`);
  await act(async () => found.click());
}

const file = (name: string, agent = "PI-Desktop") => ({ agent, file: `/home/${agent}/${name}.json`, name, project: null });
const sections = () => [...container.querySelectorAll(".skill-list-section")].map((node) =>
  `${node.querySelector(".skill-section-head")?.textContent}: ${[...node.querySelectorAll(".skill-row")].map((row) => row.textContent).join(", ")}`);
const toolRows = () => [...container.querySelectorAll(".mcp-tool-list li")].map((node) => node.textContent);

it("says first what a server can do, with the tools in use on top", async () => {
  await render();
  expect(api.getAgentMcpTools).toHaveBeenCalledWith(file("filesystem"), false);
  expect(container.querySelector('.skill-body [aria-pressed="true"], .skill-body [aria-selected="true"], .skill-body [data-state="on"]')?.textContent).toBe("What it can do");
  expect(toolRows()).toEqual(["read_media_fileRead an image4 failed5×", "write_fileCreate a file"]);
});

it("shows which servers are on and turns one off in its agent", async () => {
  api.listAgentMcpServers.mockResolvedValue({ servers: [configured("filesystem", "PI-Desktop"), configured("docs", "Claude Code"), configured("old", "Codex", [], { disabled: true })], problems: [] });
  api.setAgentMcpEnabled.mockResolvedValue({ servers: [configured("filesystem", "PI-Desktop", [], { disabled: true }), configured("docs", "Claude Code")], problems: [] });
  await render();
  // A handful of servers fits on one screen, so every section is open and nothing looks as if it could be folded.
  expect(sections()).toEqual(["On: filesystem4 failed5×, agent-recall, docs", "Off: old"]);
  expect(container.querySelector(".skill-section-head[aria-expanded]")).toBeNull();

  await click("filesystem in PI-Desktop", '[role="switch"], input');
  expect(api.setAgentMcpEnabled).toHaveBeenCalledWith(file("filesystem"), false);
  expect(container.querySelector('[role="status"], .skill-detail')?.textContent).toContain("Restart PI-Desktop");
  expect(sections()).toEqual(["On: agent-recall, docs", "Off: filesystem4 failed5×"]);

  // Claude Code has no such switch, so none is offered.
  await click("docs", ".skill-row");
  expect(container.querySelector('.skill-places [role="switch"], .skill-places input')).toBeNull();
});

it("says that a server cannot start when its program is gone, and does not try", async () => {
  api.listAgentMcpServers.mockResolvedValue({ servers: [configured("godot", "ZCode", [], { command: "/gone/godot-ai", commandMissing: true })], problems: [] });
  api.getMcpUsage.mockResolvedValue([]);
  await render();
  await click("godot", ".skill-row");
  expect(rows()).toContain("godotCannot start");
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("/gone/godot-ai");
  expect(api.getAgentMcpTools).not.toHaveBeenCalledWith(file("godot", "ZCode"), expect.anything());
});

it("starts a server that was never asked only when told to, and lets a failed try be repeated", async () => {
  api.getAgentMcpTools.mockResolvedValueOnce(null).mockRejectedValueOnce(new Error("MCP connection timed out")).mockResolvedValueOnce(canDo);
  api.getMcpUsage.mockResolvedValue([]);
  api.listAgentMcpServers.mockResolvedValue({ servers: [configured("filesystem", "PI-Desktop")], problems: [] });
  sources = [];
  await render();
  await click("Ask it");
  expect(api.getAgentMcpTools).toHaveBeenLastCalledWith(file("filesystem"), true);
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("MCP connection timed out");
  await click("Try again");
  expect(toolRows()).toEqual(["read_media_fileRead an image", "write_fileCreate a file"]);
});

it("folds the reasons that came up least into one line", async () => {
  const problem = (key: string, count: number) => ({ key, kind: "other" as const, message: key, count, lastAt: now, sessions: [session] });
  api.getMcpUsage.mockResolvedValue([{ ...denied, problems: [problem("a", 9), problem("b", 5), problem("c", 4), problem("d", 2), problem("e", 1)] }]);
  await render();
  await click("Why it failed");
  const heads = () => [...container.querySelectorAll(".mcp-problem-head strong")].map((node) => node.textContent);
  expect(heads()).toEqual(["a", "b", "c", "2 other errors"]);
  await click("2 other errors", ".mcp-problem-head");
  expect(heads()).toEqual(["a", "b", "c", "d", "e"]);
});

it("says which server fails, why and what to change, and opens the call that failed", async () => {
  await render();
  await click("Why it failed");

  expect(rows()).toEqual(["filesystem4 failed5×", "agent-recall"]);
  expect(container.querySelector(".skill-chart p")?.textContent).toBe("5calls4failed");
  expect(container.querySelector(".mcp-problem-body p")?.textContent).toBe("It may only use /playground. To let it read files elsewhere, add that folder to the end of its command and restart the agent.");
  expect([...container.querySelectorAll(".mcp-problem-head")].map((node) => node.textContent)).toEqual([
    expect.stringContaining("Used a folder that is not allowed"), expect.stringContaining("Called a tool that does not exist"),
  ]);
  // Knowing the reason is not knowing what to change.
  await click("Called a tool", ".mcp-problem-head");
  expect(container.querySelector(".mcp-problem-body p")).toBeNull();
  await click("Used a folder", ".mcp-problem-head");
  await click("12", ".mcp-problem-body button");
  expect(onOpenStep).toHaveBeenCalledWith("pi:1", "span-9");

  await click("Open settings");
  expect(api.openAgentMcpFile).toHaveBeenCalledWith("/home/PI-Desktop/filesystem.json");
});

it("does not tell how to change the settings of a server that no agent has any more", async () => {
  api.listAgentMcpServers.mockResolvedValue({ servers: [], problems: [] });
  await render();
  expect(container.querySelector(".skill-head p")?.textContent).toBe("No agent on this machine has it any more");
  await click("Why it failed");
  expect(container.querySelector(".mcp-problem-body")).not.toBeNull();
  expect(container.querySelector(".mcp-problem-body p")).toBeNull();
});

it.each([
  ["pathDenied" as const, "File access denied: /tmp/a.png is outside allowed roots. Allowed roots: /work/app"],
  ["other" as const, 'Access to "file:" protocol is blocked. Attempted URL: "file:///tmp/a.svg"'],
])("names the option that lets Playwright use other files: %s", async (kind, message) => {
  api.listAgentMcpServers.mockResolvedValue({ servers: [configured("playwright", "PI-Desktop", ["-y", "@playwright/mcp@0.0.83"])], problems: [] });
  api.getMcpUsage.mockResolvedValue([{ ...denied, server: "playwright", problems: [{ key: kind, kind, message, count: 3, lastAt: now, sessions: [session] }] }]);
  await render();
  await click("Why it failed");
  expect(container.querySelector(".mcp-problem-body p")?.textContent).toContain("--allow-unrestricted-file-access");
});

it("shows AgentRecall's own tools under the name agents use for it, however each writes it", async () => {
  await render();
  expect(rows()).toEqual(["filesystem4 failed5×", "agent-recall"]);
  await click("agent-recall", ".skill-row");
  expect([...container.querySelectorAll(".skill-place")].map((node) => node.textContent)).toEqual(["Codex", "ZCode", "Connect agents"]);

  await click("search_sessions", '[role="switch"], input');
  expect(api.automation.saveMcpServer).toHaveBeenCalledWith(expect.objectContaining({ id: "agent-recall-session-search", disabledTools: ["search_sessions"] }));
});

it("offers a server to the other agents through the gateway, turned off until it is checked", async () => {
  await render();
  await click("Let other agents use it");
  expect(api.automation.saveMcpServer).toHaveBeenCalledWith(expect.objectContaining({ id: "agent-filesystem", name: "filesystem", command: "/usr/local/bin/npx", enabled: false }));
  expect(container.querySelector(".mcp-source-editor")).not.toBeNull();
  expect([...container.querySelectorAll(".skill-place")].map((node) => node.textContent)).toEqual(["PI-Desktop", "AgentRecall gateway"]);
});

it("keeps showing the servers when the calls cannot be read, and reads both again when it is opened again", async () => {
  api.getMcpUsage.mockRejectedValueOnce(new Error("Index is busy."));
  await render();
  expect(container.textContent).toContain("Index is busy.");
  expect(rows()).toEqual(["agent-recall", "filesystem"]);
  await render(false);
  await render();
  expect(container.textContent).not.toContain("Index is busy.");
  expect(rows()).toEqual(["filesystem4 failed5×", "agent-recall"]);
});
