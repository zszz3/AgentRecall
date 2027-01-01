import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { antigravityRunner, listDiagnosticSubscriptions, readDiagnosticAccountId, UnsupportedModelError } from "./diagnostic-subscriptions";

let home: string;
let env: NodeJS.ProcessEnv;

async function put(file: string, data: unknown) {
  const target = path.join(home, file);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, typeof data === "string" ? data : JSON.stringify(data));
}

async function codexLogin(account: string) {
  await put(".codex/auth.json", {
    auth_mode: "chatgpt",
    tokens: { id_token: "synthetic", access_token: "fixture-access", refresh_token: "private", account_id: account },
  });
}

async function fakeCli(source: "codex" | "claude") {
  const windows = process.platform === "win32";
  const script = path.join(home, windows ? `${source}.cjs` : source);
  await writeFile(script, `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const { HOME, CODEX_HOME, CLAUDE_CODE_OAUTH_TOKEN, OPENAI_API_KEY, ANTHROPIC_BASE_URL } = process.env;
const codex = ${source === "codex"};
const input = fs.readFileSync(0, 'utf8');
const args = process.argv.slice(2);
const auth = codex ? JSON.parse(fs.readFileSync(path.join(CODEX_HOME, 'auth.json'))) : null;
fs.writeFileSync(path.join(__dirname, 'call.json'), JSON.stringify({
  input, args, home: HOME, cwd: process.cwd(),
  authenticated: codex ? auth.tokens.access_token === 'fixture-access' : CLAUDE_CODE_OAUTH_TOKEN === 'fixture-access',
  unsafe: Boolean(OPENAI_API_KEY || ANTHROPIC_BASE_URL || auth?.tokens.refresh_token),
}));
if (input === 'wait') setInterval(() => {}, 1000);
else if (input === 'fail') { console.error('private'); process.exit(1); }
else if (codex) {
  console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'42'}}));
  console.log(JSON.stringify({type:'turn.completed'}));
} else console.log(JSON.stringify({type:'result',subtype:'success',result:'42',modelUsage:{'claude-sonnet-4-6':{}}}));
`);
  if (windows) await put(`${source}.cmd`, `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`);
  else await chmod(script, 0o755);
}

const CONVERSATION = "83d3487e-70d8-484b-bd68-93c39fcff6bb";

/** Stands in for `agy`: it announces a conversation, leaves its files behind and deletes only the database. */
async function fakeAntigravity() {
  const windows = process.platform === "win32";
  const script = path.join(home, "antigravity.cjs");
  await writeFile(script, `const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const root = path.join(process.env.HOME, '.gemini', 'antigravity-cli');
if (args[0] === 'conversations') {
  fs.appendFileSync(path.join(__dirname, 'cleaned.txt'), args.join(' ') + '\\n');
  process.exit(0);
}
fs.writeFileSync(path.join(__dirname, 'call.json'), JSON.stringify({ args, cwd: process.cwd() }));
const prompt = args[args.indexOf('--print') + 1];
const model = args[args.indexOf('--model') + 1];
const say = (event) => console.log(JSON.stringify(event));
if (model === 'unknown') {
  say({ event: 'result', result: { conversation_id: '', status: 'ERROR', response: '', error: 'model unknown is not recognized as a known model or custom model in settings' } });
  process.exit(1);
}
fs.mkdirSync(path.join(root, 'brain', '${CONVERSATION}'), { recursive: true });
say({ event: 'init', conversation_id: '${CONVERSATION}' });
if (prompt === 'wait') setInterval(() => {}, 1000);
else say({ event: 'result', result: { conversation_id: '${CONVERSATION}', status: 'SUCCESS', response: prompt === 'tool' ? '' : '42\\n' } });
`);
  if (windows) await put("agy.cmd", `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`);
  else {
    await put("agy", `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
    await chmod(path.join(home, "agy"), 0o755);
  }
  const kept = path.join(home, ".gemini/antigravity-cli/brain/kept-conversation");
  await mkdir(kept, { recursive: true });
  return kept;
}

beforeEach(async () => {
  home = await mkdtemp(path.join(os.tmpdir(), "diagnostic-subs-"));
  env = {
    HOME: home, USERPROFILE: home, npm_config_prefix: home,
    PATH: [home, path.dirname(process.execPath)].join(path.delimiter),
    SystemRoot: process.env.SystemRoot,
  };
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

describe("subscription diagnostics", () => {
  it.each([
    ["codex", ".codex/config.toml", 'model_provider = "relay"'],
    ["claude", ".claude/settings.json", { env: { ANTHROPIC_BASE_URL: "https://relay.invalid" } }],
    ["claude", ".claude/settings.local.json", { apiKeyHelper: "fixture-helper" }],
  ] as const)("does not attribute %s usage with an inherited project override in %s", async (source, file, settings) => {
    if (source === "codex") await codexLogin("account");
    else await put(".claude/.credentials.json", { claudeAiOauth: { accessToken: "fixture-access" } });
    const cwd = path.join(home, "project", "nested");
    await mkdir(cwd, { recursive: true });
    await put(`project/${file}`, source === "codex" ? 'model = "gpt-5"' : { permissions: {} });
    expect(await readDiagnosticAccountId(source, home, env, cwd)).toMatch(/^[a-f0-9]{64}$/);
    await put(`project/${file}`, settings);
    expect(await readDiagnosticAccountId(source, home, env, cwd)).toBeNull();
  });

  it("matches only the first successful local turn of a recent Codex thread created by this login", async () => {
    await codexLogin("current");
    const now = new Date(Date.now() - 1000);
    const day = [now.getFullYear(), String(now.getMonth() + 1).padStart(2, "0"), String(now.getDate()).padStart(2, "0")].join("/");
    async function rollout(model: string, account: string, succeeded = true, age = 0) {
      const timestamp = new Date(now.getTime() - age).toISOString();
      const rows = [
        { type: "session_meta", payload: { creator_account_id: account, model_provider: "openai", source: "cli" } },
        { type: "turn_context", payload: { model, turn_id: "initial" } },
        { type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { output_tokens: 1 } } } },
        { type: "event_msg", payload: { type: succeeded ? "task_complete" : "turn_aborted", turn_id: "initial" } },
        { type: "turn_context", payload: { model: "resumed", turn_id: "next" } },
        { type: "event_msg", payload: { type: "task_complete", turn_id: "next" } },
      ];
      await put(`.codex/sessions/${day}/rollout-${model}.jsonl`, rows.map(row => JSON.stringify({ timestamp, ...row })).join("\n") + "\n");
    }
    await rollout("gpt-5", "current");
    await rollout("gpt-4", "previous");
    await rollout("aborted", "current", false);
    await rollout("past", "current", true, 8 * 86400000);
    const [subscription] = await listDiagnosticSubscriptions(home, env);
    expect(subscription.usage).toEqual([{ model: "gpt-5", lastUsedAt: now.getTime() }]);
    expect(subscription.accountId).toEqual(await readDiagnosticAccountId("codex", home, env));
    expect(JSON.stringify(subscription)).not.toMatch(/current|fixture-access|private/);
    await put(".codex/config.toml", 'model_provider = "relay"');
    expect(await readDiagnosticAccountId("codex", home, env)).toBeNull();
    await codexLogin("switched");
    await expect(subscription.run("gpt-5", "math", new AbortController().signal)).rejects.toThrow();
  });

  it.each(["codex", "claude"] as const)("runs %s only in an isolated context, cleans up and redacts errors", async (source) => {
    await fakeCli(source);
    if (source === "codex") await codexLogin("current");
    else await put(".claude/.credentials.json", { claudeAiOauth: { accessToken: "fixture-access" } });
    const [subscription] = await listDiagnosticSubscriptions(home, env);
    expect(subscription.accountId).toEqual(await readDiagnosticAccountId(source, home, env));
    const switched = { ...env, OPENAI_API_KEY: "private", ANTHROPIC_BASE_URL: "https://relay.invalid" };
    expect(await readDiagnosticAccountId(source, home, switched)).toBeNull();
    const model = source === "codex" ? "gpt-5" : "claude-sonnet-4-6";
    const { run } = (await listDiagnosticSubscriptions(home, switched))[0];
    const result = await run(model, "math", new AbortController().signal);
    expect(result.text).toBe("42");
    const call = JSON.parse(await readFile(path.join(home, "call.json"), "utf8"));
    expect(call).toMatchObject({ authenticated: true, unsafe: false, input: "math" });
    expect(call.home).not.toBe(home);
    expect(existsSync(call.home)).toBe(false);
    expect(existsSync(call.cwd)).toBe(false);
    expect(call.args).toContain(model);
    if (source === "codex") expect(call.args).toEqual(expect.arrayContaining(["--ephemeral", "read-only", "features.shell_tool=false"]));
    else {
      expect(result.model).toBe(model);
      expect(call.args).toEqual(expect.arrayContaining(["--strict-mcp-config", "--tools", "", "--no-session-persistence"]));
    }
    await expect(run(model, "fail", new AbortController().signal)).rejects.toThrow(/^Subscription CLI/);
  });

  it("awaits child shutdown and removes the private directory on cancellation", async () => {
    await fakeCli("codex");
    await codexLogin("current");
    const [{ run }] = await listDiagnosticSubscriptions(home, env);
    const controller = new AbortController();
    const running = run("gpt-5", "wait", controller.signal);
    const callPath = path.join(home, "call.json");
    try {
      await expect.poll(() => existsSync(callPath), { timeout: 2500 }).toBe(true);
    } finally {
      controller.abort();
      await expect(running).rejects.toMatchObject({ name: "AbortError" });
    }
    expect(existsSync(JSON.parse(await readFile(callPath, "utf8")).home)).toBe(false);
  });

  it("runs Antigravity without tools and removes only the conversation it created", async () => {
    const kept = await fakeAntigravity();
    const run = antigravityRunner(home, env)!;
    const signal = new AbortController().signal;
    expect(await run("gemini-4-neon-low", "math", signal)).toEqual({ text: "42" });
    const call = JSON.parse(await readFile(path.join(home, "call.json"), "utf8"));
    expect(call.args).toEqual(expect.arrayContaining(["--model", "gemini-4-neon-low", "--settings", '{"toolPermission":"strict"}', "--no-server"]));
    expect(path.basename(path.dirname(call.cwd))).toMatch(/^agent-recall-probe-/);
    expect(existsSync(call.cwd)).toBe(false);
    const created = path.join(home, ".gemini/antigravity-cli/brain", CONVERSATION);
    expect(existsSync(created)).toBe(false);
    expect(existsSync(kept)).toBe(true);
    expect((await readFile(path.join(home, "cleaned.txt"), "utf8")).trim()).toBe(`conversations clean --yes ${CONVERSATION}`);

    // A refused tool leaves no answer, which is a failed request rather than a wrong answer.
    await expect(run("gemini-4-neon-low", "tool", signal)).rejects.toThrow(/^Subscription CLI/);
    await expect(run("unknown", "math", signal)).rejects.toThrow(UnsupportedModelError);

    const controller = new AbortController();
    const waiting = run("gemini-4-neon-low", "wait", controller.signal);
    try {
      await expect.poll(() => existsSync(created), { timeout: 2500 }).toBe(true);
    } finally {
      controller.abort();
      await expect(waiting).rejects.toMatchObject({ name: "AbortError" });
    }
    expect(existsSync(created)).toBe(false);
    expect((await readFile(path.join(home, "cleaned.txt"), "utf8")).trim().split("\n")).toHaveLength(3);
  });

  it("offers no Antigravity runner without its command line tool", () => {
    expect(antigravityRunner(home, env)).toBeNull();
  });

  if (process.platform !== "win32") {
    it("finds agy in ~/.local/bin when GUI PATH omits it", async () => {
      await put(".local/bin/agy", "#!/bin/sh\nexit 0\n");
      await chmod(path.join(home, ".local/bin/agy"), 0o755);
      expect(antigravityRunner(home, { HOME: home, PATH: "/usr/bin:/bin" })).not.toBeNull();
    });
  }
});
