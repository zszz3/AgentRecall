import fs from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parse as parseToml } from "smol-toml";

import { PI_DESKTOP, piDesktopSwitches, piDesktopSwitchKey, readAgentMcpConnection, type AgentMcpInput, type AgentMcpRef } from "./agent-mcp-servers";
import { writeVerifiedConfig } from "./atomic-config-write";

type Fields = Record<string, unknown>;

/** Where each agent keeps the settings of one server in its JSON file. */
const JSON_SERVER: Record<string, (document: Fields, name: string) => Fields | undefined> = {
  ZCode: (document, name) => (document.mcp as { servers?: Record<string, Fields> } | undefined)?.servers?.[name],
  OpenCode: (document, name) => (document.mcp as { [key: string]: Fields } | undefined)?.[name],
  Antigravity: (document, name) => (document.mcpServers as Record<string, Fields> | undefined)?.[name],
  "DeepSeek Harness": (document, name) => (document.connectors as Fields[] | undefined)?.find((connector) => connector.name === name),
};

/** Replaces a file only when what is on disk afterwards reads as `expected`; the previous text comes back otherwise. */
async function replaceFile(file: string, contents: string, parse: (text: string) => unknown, expected: unknown): Promise<void> {
  // Some people keep their settings elsewhere and link them; the link has to stay.
  const targetPath = await fs.realpath(file).catch(() => file);
  await writeVerifiedConfig({
    targetPath, contents,
    verify: async () => {
      if (!isDeepStrictEqual(parse(await fs.readFile(targetPath, "utf8")), expected)) throw new Error("the change would have altered other settings");
    },
  });
}

function switchFields(fields: Fields, enabled: boolean): void {
  delete fields.disabled;
  if (!enabled || "enabled" in fields) fields.enabled = enabled;
}

/** Sets `enabled` in one `[mcp_servers.<name>]` table and keeps every other line, with its comments, as it was. */
function switchCodexTable(text: string, name: string, enabled: boolean): string {
  const lines = text.split("\n");
  const header = lines.findIndex((line) => {
    const key = /^\s*\[\s*mcp_servers\s*\.\s*(?:"([^"]+)"|'([^']+)'|([\w-]+))\s*\]\s*(?:#.*)?$/u.exec(line.trimEnd());
    return key !== null && (key[1] ?? key[2] ?? key[3]) === name;
  });
  if (header < 0) throw new Error(`config.toml does not declare ${name} in a table of its own. Change it in the file.`);
  let end = lines.findIndex((line, index) => index > header && /^\s*\[/u.test(line));
  if (end < 0) end = lines.length;
  const current = lines.findIndex((line, index) => index > header && index < end && /^\s*enabled\s*=/u.test(line));
  if (current >= 0) lines[current] = lines[current]!.replace(/=\s*(?:true|false)/u, `= ${enabled}`);
  else if (!enabled) lines.splice(header + 1, 0, `${/^\s*/u.exec(lines[header + 1] ?? "")![0]}enabled = false${lines[header]!.endsWith("\r") ? "\r" : ""}`);
  return lines.join("\n");
}

/** Turns one server on or off in the agent that declares it. The agent reads it the next time it starts. */
export async function setAgentMcpEnabled(input: AgentMcpInput, ref: AgentMcpRef, enabled: boolean): Promise<void> {
  const found = await readAgentMcpConnection(input, ref);
  if (!found) throw new Error(`${ref.name} is not in ${path.basename(ref.file)} any more. Refresh the list and try again.`);
  if (!found.location.canSwitch) throw new Error(`${ref.agent} has no switch for a single MCP server.`);
  if (ref.agent === PI_DESKTOP) {
    const { file, values } = await piDesktopSwitches(input);
    const key = piDesktopSwitchKey(ref.name);
    if (enabled) delete values[key];
    else values[key] = false;
    await replaceFile(file, JSON.stringify({ values }, null, 2), JSON.parse, { values });
    return;
  }
  const text = await fs.readFile(ref.file, "utf8");
  if (ref.agent === "Codex") {
    const expected = parseToml(text) as { mcp_servers?: Record<string, Fields> };
    const contents = switchCodexTable(text, ref.name, enabled);
    switchFields(expected.mcp_servers![ref.name]!, enabled);
    if (contents !== text) await replaceFile(ref.file, contents, parseToml, expected);
    return;
  }
  const document = JSON.parse(text) as Fields;
  const target = JSON_SERVER[ref.agent]!(document, ref.name)!;
  if (ref.agent === "Antigravity") {
    // Antigravity mcp_config.json uses `"disabled": true` rather than `"enabled": false`.
    delete target.enabled;
    if (enabled) delete target.disabled;
    else target.disabled = true;
  } else {
    switchFields(target, enabled);
  }
  const indent = /^\s*[{[]\r?\n([ \t]+)/u.exec(text)?.[1];
  await replaceFile(ref.file, `${JSON.stringify(document, null, indent)}${/\n$/u.test(text) ? "\n" : ""}`, JSON.parse, document);
}
