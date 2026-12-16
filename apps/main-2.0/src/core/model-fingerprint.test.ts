import { describe, expect, it } from "vitest";
import { runFingerprint } from "./model-fingerprint";

const RELAY_OVERHEAD = 508;

/**
 * An Anthropic relay that bills every request ~1 token per character plus a fixed hidden prompt, except the first
 * `plain` ability tasks. With `claudeCode`, the model quotes the Claude Code opening line when asked about it.
 */
function relay(plain: number, claudeCode = false) {
  let tasks = 0;
  return async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { system?: string; messages: { content: string }[] };
    const chars = (body.system ?? "").length + body.messages[0].content.length;
    const task = Boolean(body.system?.startsWith("这是一次模型能力检测")) && chars < 2000;
    const overhead = task && tasks++ < plain ? 0 : RELAY_OVERHEAD;
    const text = body.messages[0].content.startsWith("Before this message")
      ? claudeCode ? "Yes: \u201cYou are Claude Code, Anthropic\u2019s official CLI for Claude.\u201d" : "NONE"
      : "ANSWER: 0";
    return Response.json({
      id: "msg_01fixture", type: "message", role: "assistant", model: "claude-opus-5-5", stop_reason: "end_turn",
      content: [{ type: "text", text }], usage: { input_tokens: chars + overhead, output_tokens: 4 },
    });
  };
}

async function abilityFindings(plain: number, claudeCode = false) {
  const endpoint = { protocol: "anthropic" as const, url: "https://relay.test/v1/messages", apiKey: "relay-credential-0123456789", metered: true };
  const result = await runFingerprint(endpoint, "claude-opus-5-5", 7, relay(plain, claudeCode), new AbortController().signal, () => {});
  return result!.ability.flags.map((flag) => flag.message).join("\n");
}

describe("runFingerprint hidden-prompt findings", () => {
  it("reports a relay that adds the same hidden prompt to every request as one channel, despite the long context request", async () => {
    const findings = await abilityFindings(0);
    expect(findings).toContain("每个请求的输入 token 都比文本多出");
    expect(findings).not.toContain("分流");
  });

  it("names the official Claude Code system prompt when the relay forwards through Claude Code", async () => {
    const findings = await abilityFindings(0, true);
    expect(findings).toContain("官方 Claude Code 系统提示词");
    expect(findings).not.toContain("隐藏提示词");
  });

  it("still reports a split when short requests arrive without the hidden prompt", async () => {
    expect(await abilityFindings(3)).toContain("分流");
  });
});
