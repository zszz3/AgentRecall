import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { findAgentMcpServers } from "./agent-mcp-servers";
import { setAgentMcpEnabled } from "./agent-mcp-switch";

let home = "";
beforeEach(async () => { home = await fs.mkdtemp(path.join(os.tmpdir(), "mcp-switch-")); });
afterEach(async () => { await fs.rm(home, { recursive: true, force: true }); });

async function put(file: string, text: string): Promise<string> {
  const target = path.join(home, file);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, text);
  return target;
}
const input = () => ({ home, env: {}, projects: [] });
const isOff = async (name: string) => (await findAgentMcpServers(input())).servers.find((server) => server.name === name)!.locations.map(({ disabled }) => disabled);

it("turns a Codex server off and on again without touching the rest of the file", async () => {
  const text = [
    "# mine", 'model = "gpt"', "", "[mcp_servers]", "  [mcp_servers.docs]", '    command = "node" # keep', '    args = [ "a",', '      "b" ]',
    "    [mcp_servers.docs.env]", '      enabled = "x"', '  [mcp_servers."other.one"]', '    command = "other"', "",
  ].join("\n");
  const file = await put(".codex/config.toml", text);
  await setAgentMcpEnabled(input(), { agent: "Codex", file, name: "docs", project: null }, false);
  expect(await fs.readFile(file, "utf8")).toBe(text.replace("  [mcp_servers.docs]\n", "  [mcp_servers.docs]\n    enabled = false\n"));
  expect([await isOff("docs"), await isOff("other.one")]).toEqual([[true], [false]]);
  await setAgentMcpEnabled(input(), { agent: "Codex", file, name: "docs", project: null }, true);
  await setAgentMcpEnabled(input(), { agent: "Codex", file, name: "other.one", project: null }, false);
  expect([await isOff("docs"), await isOff("other.one")]).toEqual([[false], [true]]);
});

it("leaves a file alone when it cannot change it safely", async () => {
  const text = 'mcp_servers = { docs = { command = "node" } }\n';
  const file = await put(".codex/config.toml", text);
  await expect(setAgentMcpEnabled(input(), { agent: "Codex", file, name: "docs", project: null }, false)).rejects.toThrow("config.toml");
  expect(await fs.readFile(file, "utf8")).toBe(text);
});

it("uses the switch each agent has in its own file", async () => {
  const zcode = await put(".zcode/cli/config.json", `${JSON.stringify({ theme: "x", mcp: { servers: { godot: { type: "stdio", command: "g" } } } }, null, 4)}\n`);
  const dsh = await put(".dsh/mcp-registry/registry.json", JSON.stringify({ version: 1, connectors: [{ id: "1", name: "a", command: "a", enabled: true }, { id: "2", name: "b", command: "b", enabled: true }] }));
  await setAgentMcpEnabled(input(), { agent: "ZCode", file: zcode, name: "godot", project: null }, false);
  await setAgentMcpEnabled(input(), { agent: "DeepSeek Harness", file: dsh, name: "b", project: null }, false);
  expect(await fs.readFile(zcode, "utf8")).toBe(`${JSON.stringify({ theme: "x", mcp: { servers: { godot: { type: "stdio", command: "g", enabled: false } } } }, null, 4)}\n`);
  expect([await isOff("godot"), await isOff("a"), await isOff("b")]).toEqual([[true], [false], [true]]);
  await setAgentMcpEnabled(input(), { agent: "DeepSeek Harness", file: dsh, name: "b", project: null }, true);
  expect(JSON.parse(await fs.readFile(dsh, "utf8")).connectors[1]).toEqual({ id: "2", name: "b", command: "b", enabled: true });
});

it("keeps PI-Desktop's switch where PI-Desktop keeps it, not in the shared server file", async () => {
  const text = JSON.stringify({ id: "time", transport: "stdio", command: "uvx" });
  const file = await put(".agents/servers/time.json", text);
  const state = await put(".pi-desktop/agent-capabilities/mcp.json", JSON.stringify({ values: { '{"kind":"mcp","level":"global","id":"fetch"}': false } }));
  await setAgentMcpEnabled(input(), { agent: "PI-Desktop", file, name: "time", project: null }, false);
  expect(JSON.parse(await fs.readFile(state, "utf8"))).toEqual({ values: { '{"kind":"mcp","level":"global","id":"fetch"}': false, '{"kind":"mcp","level":"global","id":"time"}': false } });
  expect([await fs.readFile(file, "utf8"), await isOff("time")]).toEqual([text, [true]]);
  await setAgentMcpEnabled(input(), { agent: "PI-Desktop", file, name: "time", project: null }, true);
  expect(await isOff("time")).toEqual([false]);
});

it("toggles Antigravity servers using disabled: true without leaving enabled behind", async () => {
  const file = await put(".gemini/config/mcp_config.json", `${JSON.stringify({ mcpServers: { herd: { command: "herd" } } }, null, 2)}\n`);
  await setAgentMcpEnabled(input(), { agent: "Antigravity", file, name: "herd", project: null }, false);
  expect(JSON.parse(await fs.readFile(file, "utf8")).mcpServers.herd).toEqual({ command: "herd", disabled: true });
  expect(await isOff("herd")).toEqual([true]);
  await setAgentMcpEnabled(input(), { agent: "Antigravity", file, name: "herd", project: null }, true);
  expect(JSON.parse(await fs.readFile(file, "utf8")).mcpServers.herd).toEqual({ command: "herd" });
  expect(await isOff("herd")).toEqual([false]);
});

it("refuses for an agent that has no such switch", async () => {
  const file = await put(".claude.json", JSON.stringify({ mcpServers: { docs: { command: "node" } } }));
  expect((await findAgentMcpServers(input())).servers[0]!.locations[0]!.canSwitch).toBe(false);
  await expect(setAgentMcpEnabled(input(), { agent: "Claude Code", file, name: "docs", project: null }, false)).rejects.toThrow("Claude Code");
});
