import { createHash } from "node:crypto";
import { mkdir, mkdtemp, open, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parse as parseToml } from "smol-toml";
import { z } from "zod";
import { spawnCli } from "../../core/session-summarizer";

type Source = "codex" | "claude";
export interface SubscriptionAnswer {
  text: string;
  model?: string;
  truncated?: boolean;
}
export type SubscriptionRun = (model: string, prompt: string, signal: AbortSignal) => Promise<SubscriptionAnswer>;
const modelName = /^[a-z\d][a-z\d._-]{0,95}$/i;
const codexAuth = z.object({
  auth_mode: z.literal("chatgpt").optional(),
  OPENAI_API_KEY: z.literal("").nullish(),
  tokens: z.object({ account_id: z.string().min(1), access_token: z.string().min(1), id_token: z.string().min(1) }),
});
const claudeAuth = z.object({ claudeAiOauth: z.object({ accessToken: z.string().min(1) }) });

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

async function optionalText(file: string) {
  try {
    return await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
}

async function loginFor(source: Source, home: string, env: NodeJS.ProcessEnv) {
  if (source === "codex") {
    const dir = env.CODEX_HOME || path.join(home, ".codex");
    const auth = codexAuth.safeParse(parseJson(await optionalText(path.join(dir, "auth.json"))));
    if (!auth.success) return null;
    const { tokens } = auth.data;
    return { source, dir, tokens, accountId: createHash("sha256").update(tokens.account_id).digest("hex") };
  }
  const dir = env.CLAUDE_CONFIG_DIR || path.join(home, ".claude");
  const auth = claudeAuth.safeParse(parseJson(await optionalText(path.join(dir, ".credentials.json"))));
  if (!auth.success) return null;
  const token = auth.data.claudeAiOauth.accessToken;
  return { source, dir, token, accountId: createHash("sha256").update(token).digest("hex") };
}

export async function readDiagnosticAccountId(source: Source, home: string, env: NodeJS.ProcessEnv, cwd?: string) {
  const login = await loginFor(source, home, env);
  if (!login) return null;
  const directories = new Set([login.dir]);
  if (cwd) {
    let current = path.resolve(cwd);
    while (current !== path.resolve(home) && current !== path.dirname(current)) {
      directories.add(path.join(current, `.${source}`));
      current = path.dirname(current);
    }
  }
  if (source === "codex") {
    if (env.OPENAI_API_KEY || env.CODEX_API_KEY || env.OPENAI_BASE_URL || env.CODEX_CONFIG_PROFILE) return null;
    for (const dir of directories) {
      const config = parseToml(await optionalText(path.join(dir, "config.toml")));
      if ((config.model_provider && config.model_provider !== "openai") || config.openai_base_url || config.chatgpt_base_url
        || config.profile || config.model_providers || config.cli_auth_credentials_store) return null;
    }
  } else {
    const overrides = /^(ANTHROPIC_|CLAUDE_CODE_(OAUTH_TOKEN|USE_|API_KEY))/i;
    if (Object.keys(env).some(key => overrides.test(key) && env[key])) return null;
    const schema = z.object({ apiKeyHelper: z.unknown(), env: z.record(z.string(), z.unknown()) }).partial();
    for (const dir of directories) {
      for (const name of ["settings.json", "settings.local.json"]) {
        const text = await optionalText(path.join(dir, name));
        if (!text) continue;
        const settings = schema.safeParse(parseJson(text));
        if (!settings.success || settings.data.apiKeyHelper || Object.keys(settings.data.env ?? {}).some(key => overrides.test(key))) return null;
      }
    }
  }
  return login.accountId;
}

const eventSchema = z.object({
  timestamp: z.string(), type: z.string(),
  payload: z.object({
    type: z.string().optional(), model: z.string().optional(), turn_id: z.string().optional(),
    creator_account_id: z.string().optional(), model_provider: z.string().optional(), source: z.string().optional(),
    forked_from_id: z.string().nullish(), info: z.object({ last_token_usage: z.object({ output_tokens: z.number() }) }).nullish(),
  }),
});

function firstCodexTurn(text: string, account: string) {
  let model: string | undefined;
  let turnId: string | undefined;
  let used = false;
  for (const [index, line] of text.split("\n").entries()) {
    if (index && !line.includes('"turn_context"') && !line.includes('"event_msg"')) continue;
    const parsed = eventSchema.safeParse(parseJson(line));
    if (!parsed.success) return null;
    const { type, payload, timestamp } = parsed.data;
    if (index === 0) {
      if (type !== "session_meta" || payload.creator_account_id !== account || payload.model_provider !== "openai"
        || payload.forked_from_id || !["cli", "vscode", "exec"].includes(payload.source ?? "")) return null;
    } else if (type === "turn_context") {
      if (turnId || !payload.turn_id || !payload.model || !modelName.test(payload.model)) return null;
      turnId = payload.turn_id;
      model = payload.model;
    } else if (type === "event_msg") {
      if (payload.type === "turn_aborted" || payload.type === "error") return null;
      if (turnId && payload.type === "token_count" && (payload.info?.last_token_usage.output_tokens ?? 0) > 0) used = true;
      if (payload.type === "task_complete") {
        return used && model && turnId === payload.turn_id ? { model, lastUsedAt: Date.parse(timestamp) } : null;
      }
    }
  }
  return null;
}

async function recentCodexUsage(dir: string, account: string) {
  const now = Date.now();
  const usage = new Map<string, number>();
  const buffer = Buffer.alloc(256 * 1024);
  let remaining = 64;
  for (let age = 0; age <= 7 && remaining; age++) {
    const date = new Date(now);
    date.setDate(date.getDate() - age);
    const folder = path.join(dir, "sessions", String(date.getFullYear()), String(date.getMonth() + 1).padStart(2, "0"), String(date.getDate()).padStart(2, "0"));
    const files = await readdir(folder, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    const names = files.filter(file => file.isFile() && /^rollout-.*\.jsonl$/.test(file.name)).map(file => file.name).sort().reverse();
    for (const name of names.slice(0, remaining)) {
      remaining--;
      const file = await open(path.join(folder, name), "r").catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      if (!file) continue;
      try {
        const { bytesRead } = await file.read(buffer);
        const turn = firstCodexTurn(buffer.toString("utf8", 0, bytesRead), account);
        if (turn && turn.lastUsedAt >= now - 7 * 86400000 && turn.lastUsedAt <= now) {
          usage.set(turn.model, Math.max(usage.get(turn.model) ?? 0, turn.lastUsedAt));
        }
      } finally {
        await file.close();
      }
    }
  }
  return Array.from(usage, ([model, lastUsedAt]) => ({ model, lastUsedAt }));
}

function parseOutput(source: Source, stdout: string): SubscriptionAnswer {
  if (source === "claude") {
    const response = z.object({
      type: z.literal("result"), subtype: z.literal("success"), is_error: z.literal(false).optional(),
      result: z.string().min(1), modelUsage: z.record(z.string(), z.unknown()).optional(), stop_reason: z.string().nullish(),
    }).safeParse(parseJson(stdout));
    if (response.success) {
      const models = Object.keys(response.data.modelUsage ?? {});
      return {
        text: response.data.result,
        model: models.length === 1 && modelName.test(models[0]) ? models[0] : undefined,
        truncated: response.data.stop_reason === "max_tokens",
      };
    }
  } else {
    let text = "";
    for (const line of stdout.trim().split("\n")) {
      const event = z.object({ type: z.string(), item: z.object({ type: z.string(), text: z.string().optional() }).optional() }).safeParse(parseJson(line));
      if (!event.success || ["error", "turn.failed"].includes(event.data.type)) break;
      if (event.data.type === "item.completed" && event.data.item?.type === "agent_message") text = event.data.item.text ?? "";
      if (event.data.type === "turn.completed" && text) return { text };
    }
  }
  throw new Error("Subscription CLI returned no completed response");
}

async function runProbe(source: Source, accountId: string, home: string, env: NodeJS.ProcessEnv, model: string, prompt: string, signal: AbortSignal): Promise<SubscriptionAnswer> {
  signal.throwIfAborted();
  const login = await loginFor(source, home, env);
  if (login?.accountId !== accountId || !modelName.test(model)) throw new Error("Subscription CLI target changed");
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-recall-probe-"));
  try {
    const cwd = path.join(root, "work");
    await mkdir(cwd);
    const isolatedEnv: NodeJS.ProcessEnv = {
      HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root, TMPDIR: root, TMP: root, TEMP: root,
      PATH: env.PATH ?? env.Path, PATHEXT: env.PATHEXT, SystemRoot: env.SystemRoot, ComSpec: env.ComSpec,
    };
    let args: string[];
    if (login.source === "codex") {
      isolatedEnv.CODEX_HOME = path.join(root, ".codex");
      await mkdir(isolatedEnv.CODEX_HOME, { mode: 0o700 });
      await writeFile(path.join(isolatedEnv.CODEX_HOME, "auth.json"), JSON.stringify({
        auth_mode: "chatgpt", tokens: { ...login.tokens, refresh_token: "" }, last_refresh: new Date().toISOString(),
      }), { mode: 0o600 });
      args = ["exec", "--ephemeral", "--json", "--skip-git-repo-check", "--ignore-user-config", "--ignore-rules",
        "--sandbox", "read-only", "--model", model, "-c", 'web_search="disabled"', "-c", 'model_provider="openai"',
        ...["shell_tool", "unified_exec", "multi_agent", "apps", "plugins", "hooks", "js_repl"].flatMap(key => ["-c", `features.${key}=false`])];
    } else {
      isolatedEnv.CLAUDE_CONFIG_DIR = path.join(root, ".claude");
      isolatedEnv.CLAUDE_CODE_OAUTH_TOKEN = login.token;
      isolatedEnv.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";
      args = ["--print", "--output-format", "json", "--no-session-persistence", "--model", model,
        "--tools", "", "--strict-mcp-config", "--disable-slash-commands", "--setting-sources", "",
        "--settings", '{"disableAllHooks":true}', "--max-turns", "1", "--permission-mode", "dontAsk"];
    }
    signal.throwIfAborted();
    const limit = new AbortController();
    const proc = spawnCli(source, args, { cwd, isolatedEnv, signal: AbortSignal.any([signal, limit.signal]), input: prompt });
    const stdout = await new Promise<string>((resolve, reject) => {
      let output = "";
      let failed = false;
      proc.once("error", () => { failed = true; });
      proc.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        if (output.length + chunk.length > 1024 * 1024) limit.abort();
        else output += chunk;
      });
      proc.stderr.resume();
      proc.once("close", code => {
        if (signal.aborted) reject(signal.reason);
        else if (failed || code !== 0 || limit.signal.aborted) reject(new Error("Subscription CLI request failed"));
        else resolve(output);
      });
    });
    return parseOutput(source, stdout);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

export async function listDiagnosticSubscriptions(home: string, env: NodeJS.ProcessEnv) {
  const subscriptions = [];
  for (const source of ["codex", "claude"] as const) {
    const login = await loginFor(source, home, env);
    if (!login) continue;
    const { accountId } = login;
    subscriptions.push({
      source, accountId,
      usage: login.source === "codex" ? await recentCodexUsage(login.dir, login.tokens.account_id) : [],
      run: ((model, prompt, signal) => runProbe(source, accountId, home, env, model, prompt, signal)) satisfies SubscriptionRun,
    });
  }
  return subscriptions;
}
