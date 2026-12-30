import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentMcpCatalogService } from "./agent-mcp-catalog-service";

let root = "";
afterEach(async () => { if (root) await fs.rm(root, { recursive: true, force: true }); });

describe("AgentMcpCatalogService", () => {
  it("opens and reveals only configuration files it listed, looking again before refusing", async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "mcp-catalog-"));
    const home = path.join(root, "home");
    const repo = path.join(root, "repo");
    await fs.mkdir(home, { recursive: true });
    await fs.mkdir(repo, { recursive: true });
    await fs.writeFile(path.join(repo, ".mcp.json"), JSON.stringify({ mcpServers: { db: { url: "https://db.example.com/mcp" } } }));
    await fs.writeFile(path.join(home, ".claude.json"), "{ broken");
    const openPath = vi.fn(async () => "");
    const revealPath = vi.fn();
    const service = new AgentMcpCatalogService({ home, env: {}, localProjects: async () => [repo], openPath, revealPath, listCalls: async () => [], toolCacheFile: path.join(root, "tools.json"), readTools: async () => [] });

    await service.open(path.join(repo, ".mcp.json"));
    // A file that could not be parsed is still listed so the user can open and fix it.
    await service.reveal(path.join(home, ".claude.json"));
    await expect(service.open(path.join(root, "other.json"))).rejects.toThrow("other.json is not one of the MCP configuration files any more. Refresh the list and try again.");

    expect(openPath).toHaveBeenCalledWith(path.join(repo, ".mcp.json"));
    expect(revealPath).toHaveBeenCalledWith(path.join(home, ".claude.json"));
    const listed = await service.list();
    expect(listed.servers.map((server) => server.name)).toEqual(["db"]);
    expect(listed.problems).toEqual([{ file: path.join(home, ".claude.json"), message: ".claude.json is not valid JSON." }]);

    openPath.mockResolvedValueOnce("No application knows how to open this file");
    await expect(service.open(path.join(repo, ".mcp.json"))).rejects.toThrow("Could not open .mcp.json: No application knows how to open this file");
  });

  it("asks a server for its tools once, and never starts one from a project folder or one that is off unasked", async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "mcp-catalog-"));
    const home = path.join(root, "home");
    const repo = path.join(root, "repo");
    await fs.mkdir(path.join(home, ".codex"), { recursive: true });
    await fs.mkdir(repo, { recursive: true });
    await fs.writeFile(path.join(repo, ".mcp.json"), JSON.stringify({ mcpServers: { db: { command: "db" } } }));
    const config = path.join(home, ".codex", "config.toml");
    await fs.writeFile(config, '[mcp_servers.docs]\ncommand = "docs"\nargs = ["--token", "s3cret"]\n[mcp_servers.docs.env]\nTOKEN = "${DOCS_TOKEN}"\n[mcp_servers.old]\ncommand = "old"\nenabled = false\n');
    const readTools = vi.fn(async () => [{ name: "search", description: "Search the docs" }]);
    const create = () => new AgentMcpCatalogService({
      home, env: { DOCS_TOKEN: "t" }, localProjects: async () => [repo], openPath: async () => "", revealPath: vi.fn(), listCalls: async () => [], toolCacheFile: path.join(root, "tools.json"), readTools,
    });
    const docs = { agent: "Codex", file: config, name: "docs", project: null };
    const db = { agent: "Claude Code", file: path.join(repo, ".mcp.json"), name: "db", project: repo };

    const [first] = await Promise.all([create().tools(docs, false)]);
    expect(first?.tools).toEqual([{ name: "search", description: "Search the docs" }]);
    expect(readTools).toHaveBeenCalledWith(expect.objectContaining({ command: "docs", args: ["--token", "s3cret"], env: { TOKEN: "t" } }));
    expect(await create().tools(docs, false)).toEqual(first);
    expect(readTools).toHaveBeenCalledTimes(1);
    expect(await fs.readFile(path.join(root, "tools.json"), "utf8")).not.toContain("s3cret");

    expect(await create().tools(db, false)).toBeNull();
    expect(await create().tools({ ...docs, name: "old" }, false)).toBeNull();
    expect(readTools).toHaveBeenCalledTimes(1);
    expect((await create().tools(db, true))?.tools).toHaveLength(1);

    readTools.mockRejectedValueOnce(new Error("spawn docs ENOENT"));
    await expect(create().tools(docs, true)).rejects.toThrow("spawn docs ENOENT");
    expect(await create().tools(docs, false)).toEqual(first);
    await expect(create().tools({ ...docs, name: "nope" }, true)).rejects.toThrow("nope");
  });

  it("switches only servers it lists", async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "mcp-catalog-"));
    const file = path.join(root, ".codex", "config.toml");
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, '[mcp_servers.docs]\ncommand = "/no/such/program"\n');
    const service = new AgentMcpCatalogService({ home: root, env: {}, localProjects: async () => [], openPath: async () => "", revealPath: vi.fn(), listCalls: async () => [], toolCacheFile: path.join(root, "tools.json"), readTools: async () => [] });
    const [server] = (await service.setEnabled({ agent: "Codex", file, name: "docs", project: null }, false)).servers;
    expect(server).toMatchObject({ disabled: true, commandMissing: true });
    await expect(service.setEnabled({ agent: "Codex", file: path.join(root, "other.toml"), name: "docs", project: null }, true)).rejects.toThrow("docs");
  });
});
