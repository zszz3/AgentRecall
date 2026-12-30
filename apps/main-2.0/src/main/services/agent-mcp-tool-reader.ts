import path from "node:path";

import { connectMcpClient } from "../../automation/engine/main/mcp-client";
import type { AgentMcpConnection } from "../../core/agent-mcp-servers";
import type { AgentMcpTool } from "../../shared/ipc/agent-mcp";

/** The first start of a server may have to download it. */
const START_TIMEOUT_MS = 40_000;

/** Starts a server the way its agent does, asks which tools it has and stops it again. No tool is called. */
export async function readAgentMcpTools(connection: AgentMcpConnection, env: NodeJS.ProcessEnv = process.env): Promise<AgentMcpTool[]> {
  const { transport, command, args, url, headers } = connection;
  const inherited = Object.fromEntries(Object.entries(env).flatMap(([name, value]) => value === undefined ? [] : [[name, value]]));
  const { client } = await connectMcpClient(
    { id: "agent-mcp", name: "agent-mcp", transport, command, args, url, env: {}, enabled: true, tools: [], status: "untested", createdAt: 0, updatedAt: 0 },
    "agent-recall",
    transport === "http" ? { storedSecrets: { headers } } : {
      literalEnv: {
        ...inherited,
        // npx asks the registry about a package it already has, which can take longer than the start itself.
        npm_config_prefer_offline: "true",
        // Scripts such as npx look for node next to themselves, and an app started from the Dock has a short PATH.
        ...(path.isAbsolute(command) ? { PATH: [path.dirname(command), inherited.PATH].filter(Boolean).join(path.delimiter) } : {}),
        ...connection.env,
      },
    },
    START_TIMEOUT_MS,
  );
  try {
    const { tools } = await client.listTools(undefined, { timeout: START_TIMEOUT_MS });
    return tools.map(({ name, description }) => ({ name, description: description?.trim() ?? "" }));
  } finally {
    // The tools are known by now; a server that does not end cleanly changes nothing about them.
    await client.close().catch(() => undefined);
  }
}
