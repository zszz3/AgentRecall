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
  api.automation.saveMcpServer.mockImplementation(async (server) => server);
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
const rows = (list = "") => [...container.querySelectorAll(`${list} .mcp-row-main`)].map((node) => node.textContent);
const FILES = "filesystem2 tools · 5 calls in 90 days";
const OWN = "agent-recall1 tool · Not used";
async function click(label: string, selector = "button") {
  const found = [...document.querySelectorAll<HTMLElement>(selector)].find((node) => node.textContent?.trim().startsWith(label) || node.getAttribute("aria-label") === label);
  if (!found) throw new Error(`Missing ${label}`);
  await act(async () => found.click());
}

const file = (name: string, agent = "PI-Desktop") => ({ agent, file: `/home/${agent}/${name}.json`, name, project: null });
async function failures() {
  await click("Calls");
  await click("Only failed");
}
const places = () => [...container.querySelectorAll(".mcp-place")].map((node) => node.textContent);
const toolRows = () => [...container.querySelectorAll(".mcp-tool-list li")].map((node) => node.textContent);

it("says for every server what it can do, how much it is used and whether it is on, without opening it", async () => {
  api.listAgentMcpServers.mockResolvedValue({ servers: [configured("filesystem", "PI-Desktop"), configured("docs", "Claude Code"), configured("old", "Codex", [], { disabled: true })], problems: [] });
  api.getAgentMcpTools.mockImplementation(async (ref: { name: string }) => ref.name === "old" ? null : canDo);
  await render();
  expect(rows()).toEqual([FILES, OWN, "docs2 tools · Not used", "oldNot used"]);
  const isOn = (name: string) => container.querySelector(`[role="switch"][aria-label="${name}"]`)?.getAttribute("aria-checked");
  expect(["filesystem", "agent-recall", "old", "docs"].map(isOn)).toEqual(["true", "true", "false", undefined]);
  // Claude Code has no switch for one server, so the row says how it stands instead.
  expect(container.querySelector(".mcp-row-state")?.textContent).toBe("On");
  // Only what is chosen by the user may start a server that is off.
  expect(api.getAgentMcpTools).not.toHaveBeenCalledWith(expect.anything(), true);
});

it("lists the tools of the chosen server, the ones in use on top, and does not dwell on failures", async () => {
  await render();
  expect(toolRows()).toEqual(["read_media_fileRead an image5×", "write_fileCreate a file"]);
  expect(container.textContent).not.toMatch(/fail/iu);
});

it("turns a server off everywhere from its row, and in one agent from its details", async () => {
  const servers = (off: string[]) => [configured("docs", "PI-Desktop", ["a"], { disabled: off.includes("PI-Desktop") }), configured("docs", "ZCode", ["b"], { disabled: off.includes("ZCode") }), configured("docs", "Claude Code", ["c"])];
  api.listAgentMcpServers.mockResolvedValue({ servers: servers([]), problems: [] });
  api.getMcpUsage.mockResolvedValue([]);
  sources = [];
  await render();
  api.setAgentMcpEnabled.mockResolvedValueOnce({ servers: servers(["ZCode"]), problems: [] });
  await click("docs in ZCode", '[role="switch"]');
  expect(api.setAgentMcpEnabled.mock.calls).toEqual([[file("docs", "ZCode"), false]]);
  expect(container.querySelector('[role="status"]')?.textContent).toBe("Turned off. Restart ZCode for it to take effect.");
  expect(container.querySelector('[role="switch"][aria-label="docs"]')?.getAttribute("aria-checked")).toBe("true");

  api.setAgentMcpEnabled.mockClear();
  api.setAgentMcpEnabled.mockResolvedValue({ servers: servers(["PI-Desktop", "ZCode"]), problems: [] });
  await click("docs", '[role="switch"]');
  // ZCode is off already.
  expect(api.setAgentMcpEnabled.mock.calls).toEqual([[file("docs"), false]]);
  expect(container.querySelector('[role="switch"][aria-label="docs"]')?.getAttribute("aria-checked")).toBe("false");
  expect(container.querySelector('[role="status"]')?.textContent).toBe("Turned off. Restart PI-Desktop for it to take effect. Claude Code still has it and can only turn it off in its own settings.");
});

it("turns a shared server off for the other agents too", async () => {
  sources = [...sources, source("agent-filesystem", "filesystem", { enabled: true, tools: [{ name: "read_media_file", inputSchema: {} }] })];
  api.setAgentMcpEnabled.mockResolvedValue({ servers: [configured("filesystem", "PI-Desktop", [], { disabled: true })], problems: [] });
  await render();
  await click("filesystem", '[role="switch"]');
  expect(api.setAgentMcpEnabled).toHaveBeenCalledWith(file("filesystem"), false);
  expect(api.automation.saveMcpServer).toHaveBeenCalledWith(expect.objectContaining({ id: "agent-filesystem", enabled: false }));
  expect(container.querySelector('[role="switch"][aria-label="filesystem"]')?.getAttribute("aria-checked")).toBe("false");
});

it("switches AgentRecall's own tools at the source, for every agent at once", async () => {
  await render();
  await click("agent-recall", '[role="switch"]');
  expect(api.automation.saveMcpServer).toHaveBeenCalledWith(expect.objectContaining({ id: "agent-recall-session-search", enabled: false }));
  expect(api.setAgentMcpEnabled).not.toHaveBeenCalled();
});

it("says that a server cannot start when its program is gone, and does not try", async () => {
  api.listAgentMcpServers.mockResolvedValue({ servers: [configured("godot", "ZCode", [], { command: "/gone/godot-ai", commandMissing: true })], problems: [] });
  api.getMcpUsage.mockResolvedValue([]);
  await render();
  await click("godot", ".mcp-row-main");
  expect(rows()).toContain("godotCannot start: its program is gone");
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
  await failures();
  const heads = () => [...container.querySelectorAll(".mcp-problem-head strong")].map((node) => node.textContent);
  expect(heads()).toEqual(["a", "b", "c", "2 other errors"]);
  await click("2 other errors", ".mcp-problem-head");
  expect(heads()).toEqual(["a", "b", "c", "d", "e"]);
});

it("says which server fails, why and what to change, and opens the call that failed", async () => {
  await render();
  await failures();

  expect(container.querySelector(".mcp-problem-body p")?.textContent).toBe("It may only use /playground. To let it read files elsewhere, add that folder to the end of its command and restart the agent.");
  expect([...container.querySelectorAll(".mcp-problem-head")].map((node) => node.textContent)).toEqual([
    expect.stringContaining("Used a folder that is not allowed"), expect.stringContaining("Called a tool that does not exist"),
  ]);
  // Knowing the reason is not knowing what to change. Independent multi-expand keeps the first item open.
  await click("Called a tool", ".mcp-problem-head");
  const calledToolBody = [...container.querySelectorAll("li")]
    .find((node) => node.textContent?.includes("Called a tool"))
    ?.querySelector(".mcp-problem-body");
  expect(calledToolBody).not.toBeNull();
  expect(calledToolBody?.querySelector("p")).toBeNull();
  await click("Draw the map", ".mcp-problem-body button *");
  expect(onOpenStep).toHaveBeenCalledWith("pi:1", "span-9");

  await click("Open settings");
  expect(api.openAgentMcpFile).toHaveBeenCalledWith("/home/PI-Desktop/filesystem.json");
});

it("does not tell how to change the settings of a server that no agent has any more", async () => {
  api.listAgentMcpServers.mockResolvedValue({ servers: [], problems: [] });
  await render();
  // Its calls are all that is left, so there is nothing to switch.
  expect(rows('[aria-label="Removed"]')).toEqual(["filesystem5 calls in 90 days"]);
  expect(container.querySelector('[aria-label="Removed"] [role="switch"]')).toBeNull();
  await click("filesystem", ".mcp-row-main");
  await failures();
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
  await failures();
  expect(container.querySelector(".mcp-problem-body p")?.textContent).toContain("--allow-unrestricted-file-access");
});

it("shows AgentRecall's own tools under the name agents use for it, however each writes it", async () => {
  await render();
  expect(rows()).toEqual([FILES, OWN]);
  await click("agent-recall", ".mcp-row-main");
  expect(places()).toEqual(["CodexOn", "ZCodeOn", "Connect other agents"]);

  await click("search_sessions", '[role="switch"], input');
  expect(api.automation.saveMcpServer).toHaveBeenCalledWith(expect.objectContaining({ id: "agent-recall-session-search", disabledTools: ["search_sessions"] }));
});

it("lets the agents connected to AgentRecall use a server with one click", async () => {
  api.automation.saveMcpServer.mockImplementation(async (server) => ({ ...server, status: "connected" as const }));
  await render();
  expect(places()).toEqual(["PI-Desktop", "Let other agents use it"]);
  await click("Let other agents use it");
  expect(api.automation.saveMcpServer.mock.calls.map(([server]) => [server.id, server.command, server.enabled])).toEqual([
    ["agent-filesystem", "/usr/local/bin/npx", false], ["agent-filesystem", "/usr/local/bin/npx", true],
  ]);
  expect(container.querySelector('[role="status"]')?.textContent).toBe("Codex, ZCode can use it now.");
  expect(places()).toEqual(["PI-Desktop", "Other agents"]);
  expect([...container.querySelectorAll('.mcp-place:last-child [role="img"]')].map((node) => node.getAttribute("aria-label"))).toEqual(["Codex", "ZCode"]);
});

it.each([
  ["it does not start", {}, { status: "error" as const, lastError: "spawn ENOENT" }, "spawn ENOENT"],
  // Values are not copied, and without them the server could quietly work on other data.
  ["it needs a variable", { envNames: ["DATA_FILE"] }, { status: "connected" as const }, "DATA_FILE"],
])("adds a server turned off and says what is missing when %s", async (_case, config, result, message) => {
  api.listAgentMcpServers.mockResolvedValue({ servers: [configured("filesystem", "PI-Desktop", [], config), configured("agent-recall", "ZCode")], problems: [] });
  api.automation.saveMcpServer.mockImplementation(async (server) => ({ ...server, ...result }));
  await render();
  await click("Let other agents use it");
  expect(api.automation.saveMcpServer.mock.calls.map(([server]) => server.enabled)).toEqual([false]);
  expect(container.querySelector('.mcp-detail > [role="alert"]')?.textContent).toContain(message);
  expect(container.querySelector(".mcp-source-editor")).not.toBeNull();
});

it("keeps showing the servers when the calls cannot be read, and reads both again when it is opened again", async () => {
  api.getMcpUsage.mockRejectedValueOnce(new Error("Index is busy."));
  await render();
  expect(container.textContent).toContain("Index is busy.");
  expect(rows()).toEqual([OWN, FILES.replace("5 calls in 90 days", "Not used")]);
  await render(false);
  await render();
  expect(container.textContent).not.toContain("Index is busy.");
  expect(rows()).toEqual([FILES, OWN]);
});
