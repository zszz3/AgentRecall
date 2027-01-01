import fs from "node:fs/promises";
import path from "node:path";
import { parse as parseToml } from "smol-toml";

import { redactSecrets } from "./experience-extraction";
import { resolvePiDesktopDataDir } from "./session-loaders/pi-desktop";

type Env = Record<string, string | undefined>;
type Fields = Record<string, unknown>;

const REDACTED = "[redacted]";
/** Flags, query parameters and `NAME=value` arguments whose values are credentials. */
const SECRET_NAME = /key|token|secret|passw(?:or)?d|auth|credential/i;

export interface AgentMcpLocation {
  agent: string;
  scope: "user" | "project";
  /** The project folder for servers that only apply inside one project. */
  project: string | null;
  /** The configuration file that declares the server. */
  file: string;
  /** This agent does not start the server. */
  disabled: boolean;
  /** Whether the agent has a switch for one server that can be set from outside. */
  canSwitch: boolean;
}

/** One declaration of a server: the same file may declare it for several projects. */
export type AgentMcpRef = Pick<AgentMcpLocation, "agent" | "file" | "project"> & { name: string };
export interface AgentMcpInput { home: string; env: Env; projects: readonly string[] }

/** How to reach a server, with the real values. Never leaves the main process. */
export interface AgentMcpConnection {
  transport: "stdio" | "http";
  command: string;
  args: string[];
  env: Record<string, string>;
  url: string;
  headers: Record<string, string>;
}

export interface AgentMcpServer {
  name: string;
  transport: "stdio" | "http";
  command: string | null;
  /** Arguments with credential-shaped values replaced. */
  args: string[];
  /** The address with credential query values replaced. */
  url: string | null;
  /** Names of the environment variables the agent passes; values are never read out. */
  envNames: string[];
  /** Names of the request headers the agent sends; values are never read out. */
  headerNames: string[];
  /** Every agent that has the server turns it off. */
  disabled: boolean;
  /** The program it is started with does not exist, so it cannot start. */
  commandMissing: boolean;
  locations: AgentMcpLocation[];
}

export interface AgentMcpProblem {
  file: string;
  message: string;
}

export interface AgentMcpCatalog {
  servers: AgentMcpServer[];
  problems: AgentMcpProblem[];
}

type ServerFields = Omit<AgentMcpServer, "locations" | "commandMissing">;
interface Found {
  server: ServerFields;
  location: AgentMcpLocation;
  fields: Fields;
}

/** Agents whose own configuration has a switch per server; Claude Code only turns servers off per project. */
const SWITCHABLE: ReadonlySet<string> = new Set(["Codex", "ZCode", "OpenCode", "DeepSeek Harness", "Antigravity"]);
export const PI_DESKTOP = "PI-Desktop";

interface Source {
  agent: string;
  file: string;
  format: "json" | "toml";
  scope: "user" | "project";
  project: string | null;
  read(document: Fields): Array<[name: string, fields: Fields, project: string | null]>;
}

function record(value: unknown): Fields | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Fields : null;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function texts(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function names(value: unknown): string[] {
  return Object.keys(record(value) ?? {}).sort((left, right) => left.localeCompare(right));
}

function directory(env: Env, variable: string, fallback: string): string {
  const value = env[variable]?.trim();
  return value && path.isAbsolute(value) ? value : fallback;
}

function redactArgs(args: readonly string[]): string[] {
  return args.map((arg, index) => {
    const previous = args[index - 1];
    if (previous?.startsWith("-") && !previous.includes("=") && SECRET_NAME.test(previous) && !arg.startsWith("-")) return REDACTED;
    const assigned = /^(-{0,2}[A-Za-z0-9_.-]+)=(.+)$/.exec(arg);
    if (assigned && SECRET_NAME.test(assigned[1]!)) return `${assigned[1]}=${REDACTED}`;
    return redactSecrets(arg);
  });
}

function redactUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    // Not an absolute address; show it with only the generic credential shapes removed.
    return redactSecrets(value);
  }
  if (url.username || url.password) {
    url.username = "";
    url.password = "";
  }
  const query = [...url.searchParams.keys()].some((key) => SECRET_NAME.test(key))
    ? `?${url.search.slice(1).split("&").map((pair) => {
      const [key = "", ...rest] = pair.split("=");
      return rest.length && SECRET_NAME.test(decodeURIComponent(key)) ? `${key}=${REDACTED}` : pair;
    }).join("&")}`
    : url.search;
  return `${url.origin}${url.pathname}${query}${url.hash}`;
}

/**
 * Reads one server entry. The agents spell the same fields differently: OpenCode puts the whole
 * command line in `command` and the variables in `environment`, Gemini CLI and Qwen Code use
 * `httpUrl` for streamable HTTP, Codex names a bearer token variable and separate header tables.
 */
function serverFrom(fields: Fields): Omit<ServerFields, "name"> | null {
  const commandLine = Array.isArray(fields.command) ? texts(fields.command) : [];
  const command = commandLine[0] ?? text(fields.command);
  const url = text(fields.httpUrl) ?? text(fields.url) ?? text(fields.serverUrl);
  if (!command && !url) return null;
  const headerNames = new Set([...names(fields.headers), ...names(fields.http_headers), ...names(fields.env_http_headers)]);
  if (text(fields.bearer_token_env_var)) headerNames.add("Authorization");
  return {
    transport: command ? "stdio" : "http",
    command,
    args: command ? redactArgs([...commandLine.slice(1), ...texts(fields.args)]) : [],
    url: command || !url ? null : redactUrl(url),
    envNames: command ? [...new Set([...names(fields.env), ...names(fields.environment)])].sort((left, right) => left.localeCompare(right)) : [],
    headerNames: [...headerNames].sort((left, right) => left.localeCompare(right)),
    disabled: fields.enabled === false || fields.disabled === true,
  };
}

function entries(value: unknown, project: string | null = null): Array<[string, Fields, string | null]> {
  return Object.entries(record(value) ?? {}).flatMap(([name, fields]) => {
    const entry = record(fields);
    return entry ? [[name, entry, project] as [string, Fields, string | null]] : [];
  });
}

function userSources(home: string, env: Env): Source[] {
  const claude = env.CLAUDE_CONFIG_DIR?.trim() && path.isAbsolute(env.CLAUDE_CONFIG_DIR.trim())
    ? path.join(env.CLAUDE_CONFIG_DIR.trim(), ".claude.json")
    : path.join(home, ".claude.json");
  const codex = directory(env, "CODEX_HOME", path.join(home, ".codex"));
  const opencode = path.join(directory(env, "XDG_CONFIG_HOME", path.join(home, ".config")), "opencode");
  const qwen = directory(env, "QWEN_HOME", path.join(home, ".qwen"));
  const omp = directory(env, "PI_CODING_AGENT_DIR", path.join(home, ".omp", "agent"));
  const user = { scope: "user" as const, project: null };
  return [
    {
      ...user, agent: "Claude Code", file: claude, format: "json",
      // `projects` holds the servers Claude Code adds with local scope, keyed by project folder.
      read: (document) => [
        ...entries(document.mcpServers),
        ...Object.entries(record(document.projects) ?? {}).flatMap(([folder, settings]) => entries(record(settings)?.mcpServers, folder)),
      ],
    },
    { ...user, agent: "Codex", file: path.join(codex, "config.toml"), format: "toml", read: (document) => entries(document.mcp_servers) },
    { ...user, agent: "Oh My Pi", file: path.join(omp, "mcp.json"), format: "json", read: (document) => entries(document.mcpServers) },
    { ...user, agent: "Gemini CLI", file: path.join(home, ".gemini", "settings.json"), format: "json", read: (document) => entries(document.mcpServers) },
    { ...user, agent: "Qwen Code", file: path.join(qwen, "settings.json"), format: "json", read: (document) => entries(document.mcpServers) },
    { ...user, agent: "OpenCode", file: path.join(opencode, "opencode.json"), format: "json", read: (document) => entries(document.mcp) },
    { ...user, agent: "Cursor", file: path.join(home, ".cursor", "mcp.json"), format: "json", read: (document) => entries(document.mcpServers) },
    { ...user, agent: "Antigravity", file: path.join(home, ".gemini", "config", "mcp_config.json"), format: "json", read: (document) => entries(document.mcpServers) },
    {
      ...user, agent: "DeepSeek Harness", file: path.join(directory(env, "DSH_HOME", path.join(home, ".dsh")), "mcp-registry", "registry.json"), format: "json",
      read: (document) => (Array.isArray(document.connectors) ? document.connectors : []).flatMap((connector): Array<[string, Fields, null]> => {
        const name = text(record(connector)?.name);
        return name ? [[name, connector as Fields, null]] : [];
      }),
    },
    { ...user, agent: "ZCode", file: path.join(home, ".zcode", "cli", "config.json"), format: "json", read: (document) => entries(record(document.mcp)?.servers) },
  ];
}

function projectSources(project: string): Source[] {
  const source = { scope: "project" as const, project };
  return [
    { ...source, agent: "Claude Code", file: path.join(project, ".mcp.json"), format: "json", read: (document) => entries(document.mcpServers, project) },
    { ...source, agent: "Codex", file: path.join(project, ".codex", "config.toml"), format: "toml", read: (document) => entries(document.mcp_servers, project) },
    { ...source, agent: "Oh My Pi", file: path.join(project, ".omp", "mcp.json"), format: "json", read: (document) => entries(document.mcpServers, project) },
    { ...source, agent: "Gemini CLI", file: path.join(project, ".gemini", "settings.json"), format: "json", read: (document) => entries(document.mcpServers, project) },
    { ...source, agent: "Qwen Code", file: path.join(project, ".qwen", "settings.json"), format: "json", read: (document) => entries(document.mcpServers, project) },
    { ...source, agent: "OpenCode", file: path.join(project, "opencode.json"), format: "json", read: (document) => entries(document.mcp, project) },
    { ...source, agent: "Cursor", file: path.join(project, ".cursor", "mcp.json"), format: "json", read: (document) => entries(document.mcpServers, project) },
    { ...source, agent: "Antigravity", file: path.join(project, ".agents", "mcp_config.json"), format: "json", read: (document) => entries(document.mcpServers, project) },
  ];
}

/** PI-Desktop keeps one file per server, named after it. */
async function piDesktopSources(folder: string, project: string | null): Promise<Source[]> {
  const directory = path.join(folder, ".agents", "servers");
  let files: string[];
  try {
    files = await fs.readdir(directory);
  } catch {
    // Without PI-Desktop there is no such folder.
    return [];
  }
  return files.filter((file) => file.endsWith(".json")).sort().map((file) => ({
    agent: "PI-Desktop", file: path.join(directory, file), format: "json", scope: project ? "project" : "user", project,
    read: (document) => [[text(document.id) ?? path.basename(file, ".json"), document, project]],
  }));
}

/** PI-Desktop keeps the switches of its shared servers apart from the servers, in its own data folder. */
export async function piDesktopSwitches({ home, env }: Pick<AgentMcpInput, "home" | "env">): Promise<{ file: string; values: Record<string, unknown> }> {
  const file = path.join(resolvePiDesktopDataDir(home, env), "agent-capabilities", "mcp.json");
  try {
    return { file, values: record(record(JSON.parse(await fs.readFile(file, "utf8")))?.values) ?? {} };
  } catch {
    // PI-Desktop writes the file with the first switch and treats a missing or broken one as "everything on".
    return { file, values: {} };
  }
}

/** The key PI-Desktop gives the switch of a server that applies to all projects. */
export const piDesktopSwitchKey = (name: string): string => JSON.stringify({ kind: "mcp", level: "global", id: name });

async function readSource(source: Source): Promise<{ found: Found[]; problem: AgentMcpProblem | null }> {
  let content: string;
  try {
    content = await fs.readFile(source.file, "utf8");
  } catch (error) {
    // Most agents and projects do not have every file; only an unreadable existing file is a problem.
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { found: [], problem: null };
    return { found: [], problem: { file: source.file, message: `Could not read ${path.basename(source.file)}: ${(error as Error).message}` } };
  }
  // Antigravity leaves its file empty until a server is added.
  if (!content.trim()) return { found: [], problem: null };
  let document: Fields | null;
  try {
    document = record(source.format === "toml" ? parseToml(content) : JSON.parse(content));
  } catch {
    // The agent reports its own broken file; here it only stops this file from being listed.
    return { found: [], problem: { file: source.file, message: `${path.basename(source.file)} is not valid ${source.format === "toml" ? "TOML" : "JSON"}.` } };
  }
  const found = source.read(document ?? {}).flatMap(([name, fields, project]) => {
    const server = serverFrom(fields);
    return server ? [{
      server: { name, ...server },
      location: { agent: source.agent, scope: project ? "project" as const : source.scope, project, file: source.file, disabled: server.disabled, canSwitch: SWITCHABLE.has(source.agent) },
      fields,
    }] : [];
  });
  return { found, problem: null };
}

function signature(server: Pick<AgentMcpServer, "name" | "transport" | "command" | "args" | "url">): string {
  return [server.name, server.transport, server.command ?? "", server.args.join("\u0000"), server.url ?? ""].join("\n");
}

async function commandMissing({ command }: Pick<AgentMcpServer, "command">): Promise<boolean> {
  // A bare name is looked up in the agent's own PATH, which is not known here.
  if (!command || !path.isAbsolute(command)) return false;
  return fs.access(command).then(() => false, (error: NodeJS.ErrnoException) => error.code === "ENOENT" || error.code === "ENOTDIR");
}

async function readSources(input: AgentMcpInput): Promise<{ found: Found[]; problems: AgentMcpProblem[] }> {
  const user = userSources(input.home, input.env);
  // A project at the home folder would read `~/.codex/config.toml` a second time as a project file.
  const userFiles = new Set(user.map((source) => path.resolve(source.file)));
  const projects = [...new Set(input.projects)].filter((project) => path.isAbsolute(project));
  const sources = [
    ...user,
    ...await piDesktopSources(input.home, null),
    ...projects.flatMap(projectSources).filter((source) => !userFiles.has(path.resolve(source.file))),
    ...(await Promise.all(projects.filter((project) => path.resolve(project) !== path.resolve(input.home))
      .map((project) => piDesktopSources(project, project)))).flat(),
  ];
  const results = await Promise.all(sources.map(readSource));
  const found = results.flatMap((result) => result.found);
  const shared = found.filter(({ location }) => location.agent === PI_DESKTOP && location.scope === "user");
  if (shared.length > 0) {
    const { values } = await piDesktopSwitches(input);
    for (const { server, location } of shared) {
      server.disabled = location.disabled = values[piDesktopSwitchKey(server.name)] === false;
      location.canSwitch = true;
    }
  }
  return { found, problems: results.flatMap((result) => result.problem ? [result.problem] : []) };
}

/**
 * Finds the MCP servers configured in the agents on this machine and in the given project
 * folders. The same server declared in several places is listed once with every location.
 * Only names of variables and headers are returned: their values are often credentials.
 */
export async function findAgentMcpServers(input: AgentMcpInput): Promise<AgentMcpCatalog> {
  const { found, problems } = await readSources(input);
  const servers = new Map<string, AgentMcpServer>();
  for (const { server, location } of found) {
    const key = signature(server);
    const existing = servers.get(key);
    if (!existing) {
      servers.set(key, { ...server, commandMissing: await commandMissing(server), locations: [location] });
      continue;
    }
    existing.disabled &&= server.disabled;
    existing.envNames = [...new Set([...existing.envNames, ...server.envNames])].sort((left, right) => left.localeCompare(right));
    existing.headerNames = [...new Set([...existing.headerNames, ...server.headerNames])].sort((left, right) => left.localeCompare(right));
    existing.locations.push(location);
  }
  return {
    servers: [...servers.values()].sort((left, right) => left.name.localeCompare(right.name) || (left.url ?? left.command ?? "").localeCompare(right.url ?? right.command ?? "")),
    problems,
  };
}

/** Agents let a value name an environment variable: `${NAME}`, `${NAME:-default}`, `${env:NAME}` or `{env:NAME}`. */
function expandVariables(value: string, env: Env): string {
  return value.replace(/\$\{(?:env:)?([A-Za-z_]\w*)(?::-([^}]*))?\}|\{env:([A-Za-z_]\w*)\}/gu, (whole, name: string | undefined, fallback: string | undefined, bare: string | undefined) =>
    env[name ?? bare ?? ""] ?? fallback ?? whole);
}

function values(fields: unknown, env: Env): Record<string, string> {
  return Object.fromEntries(Object.entries(record(fields) ?? {}).flatMap(([name, value]) => typeof value === "string" ? [[name, expandVariables(value, env)]] : []));
}

/** The connection behind one declaration, and a key that stays the same as long as its server does. */
export async function readAgentMcpConnection(input: AgentMcpInput, ref: AgentMcpRef): Promise<{ key: string; location: AgentMcpLocation; connection: AgentMcpConnection } | null> {
  const match = (await readSources(input)).found.find(({ server, location }) =>
    server.name === ref.name && location.agent === ref.agent && location.file === ref.file && location.project === ref.project);
  if (!match) return null;
  const { fields, server, location } = match;
  const { env } = input;
  const commandLine = Array.isArray(fields.command) ? texts(fields.command) : [];
  const headers = { ...values(fields.headers, env), ...values(fields.http_headers, env) };
  for (const [name, variable] of Object.entries(record(fields.env_http_headers) ?? {})) {
    const value = typeof variable === "string" ? env[variable] : undefined;
    if (value) headers[name] = value;
  }
  const token = env[text(fields.bearer_token_env_var) ?? ""];
  if (token) headers.Authorization = `Bearer ${token}`;
  return {
    key: signature(server),
    location,
    connection: {
      transport: server.transport,
      command: expandVariables(server.command ?? "", env),
      args: [...commandLine.slice(1), ...texts(fields.args)].map((arg) => expandVariables(arg, env)),
      env: { ...values(fields.env, env), ...values(fields.environment, env) },
      url: expandVariables(text(fields.httpUrl) ?? text(fields.url) ?? text(fields.serverUrl) ?? "", env),
      headers,
    },
  };
}
