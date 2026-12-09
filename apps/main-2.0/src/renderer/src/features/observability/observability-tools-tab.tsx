import { useMemo, useState } from "react";
import type { CSSProperties, ReactElement } from "react";
import { AlertTriangle, ArrowRight, ArrowUpRight, GitFork, PlugZap, Radio, Wrench } from "lucide-react";
import type {
  ObservabilitySessionRow,
  ObservabilityToolStat,
} from "../../../../core/types";
import type { GatewaySnapshot } from "../../../../shared/ipc/model-gateway";
import { formatCompactNumber, formatTokenCount } from "../../format-count";
import { localize, type LanguageMode } from "../../language";
import { AgentIcon } from "../sessions/agent-icon";
import {
  formatUsd,
  type WorkbenchModelSpendRow,
} from "../workbench/workbench-economics";

function formatShortMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return "—";
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  const sec = ms / 1_000;
  return sec >= 10 ? `${Math.round(sec)}s` : `${Math.round(sec * 10) / 10}s`;
}

export function ObservabilityToolsAndSubagentsTab({
  sessions,
  tools,
  language,
  onOpenFullSession,
}: {
  sessions: readonly ObservabilitySessionRow[];
  tools: readonly ObservabilityToolStat[];
  language: LanguageMode;
  onOpenFullSession: (sessionKey: string) => void;
}): ReactElement {
  const l = (en: string, zh: string) => localize(language, en, zh);
  const [toolFilter, setToolFilter] = useState<"all" | "mcp" | "builtin">("all");

  const radarSessions = useMemo(() => {
    return sessions
      .filter(
        (s) =>
          s.subagentCount > 0
          || s.errorTurnCount >= 2
          || s.peakFillPercent >= 85
          || s.compactionCount >= 2,
      )
      .sort(
        (a, b) =>
          b.subagentCount - a.subagentCount
          || b.errorTurnCount - a.errorTurnCount
          || b.peakFillPercent - a.peakFillPercent,
      )
      .slice(0, 12);
  }, [sessions]);

  const filteredTools = useMemo(() => {
    if (toolFilter === "mcp") return tools.filter((t) => t.isMcp);
    if (toolFilter === "builtin") return tools.filter((t) => !t.isMcp);
    return tools;
  }, [toolFilter, tools]);

  const maxToolCalls = useMemo(
    () => Math.max(1, ...filteredTools.map((t) => t.callCount)),
    [filteredTools],
  );

  const mcpCount = useMemo(() => tools.filter((t) => t.isMcp).length, [tools]);

  return (
    <div className="obs-section-stack">
      <section className="obs-panel-card" aria-label={l("Subagent swarms and behavioral radar", "多子代理协同与异常行为雷达")}>
        <header className="obs-panel-head">
          <div className="obs-panel-title">
            <GitFork size={14} />
            <strong>{l("Multi-Agent swarms & anomaly radar", "多子代理协同拓扑与异常会话雷达")}</strong>
            <span className="obs-count-pill">{radarSessions.length}</span>
          </div>
          <span className="obs-panel-caption">
            {l(
              "Parent vs subagent spend split, error storms, and near-full context runs",
              "汇总主/子 Agent 花费分摊、连续报错轮次与高水位临近压缩会话",
            )}
          </span>
        </header>

        {radarSessions.length > 0 ? (
          <div className="obs-radar-grid">
            {radarSessions.map((sess) => {
              const totalFamilyTokens = sess.peakPromptTokens + sess.subagentTotalTokens;
              const subSharePct = sess.subagentCount > 0 && totalFamilyTokens > 0
                ? Math.min(92, Math.max(8, Math.round((sess.subagentTotalTokens / Math.max(1, sess.latestPromptTokens + sess.subagentTotalTokens)) * 100)))
                : 0;
              return (
                <button
                  key={sess.sessionKey}
                  type="button"
                  className="obs-radar-card"
                  onClick={() => onOpenFullSession(sess.sessionKey)}
                >
                  <div className="obs-radar-top">
                    <span className="obs-radar-who">
                      <AgentIcon source={sess.iconSource} size={14} />
                      <strong>{sess.title}</strong>
                    </span>
                    <ArrowUpRight size={13} className="obs-radar-arrow" />
                  </div>

                  <div className="obs-radar-badges">
                    {sess.subagentCount > 0 ? (
                      <span className="obs-tag" data-tone="info">
                        {l(`${sess.subagentCount} subagents`, `派发 ${sess.subagentCount} 个子 Agent`)}
                      </span>
                    ) : null}
                    {sess.errorTurnCount >= 2 ? (
                      <span className="obs-tag" data-tone="warn">
                        <AlertTriangle size={11} />
                        {l(`${sess.errorTurnCount} error turns`, `${sess.errorTurnCount} 轮执行报错`)}
                      </span>
                    ) : null}
                    {sess.peakFillPercent >= 85 ? (
                      <span className="obs-tag" data-tone="warn">
                        {l(`Peak ${sess.peakFillPercent}%`, `峰值满载 ${sess.peakFillPercent}%`)}
                      </span>
                    ) : null}
                    {sess.compactionCount >= 2 ? (
                      <span className="obs-tag" data-tone="info">
                        {l(`${sess.compactionCount} compactions`, `自动压缩 ${sess.compactionCount} 次`)}
                      </span>
                    ) : null}
                  </div>

                  {sess.subagentCount > 0 ? (
                    <div className="obs-subagent-split">
                      <div className="obs-subagent-split-bar" aria-hidden="true">
                        <i className="is-main" style={{ width: `${100 - subSharePct}%` } as CSSProperties} />
                        <i className="is-sub" style={{ width: `${subSharePct}%` } as CSSProperties} />
                      </div>
                      <div className="obs-subagent-split-labels">
                        <span>
                          {l(
                            `Main ${formatUsd(sess.estimatedCostUsd)}`,
                            `主 Agent ${formatUsd(sess.estimatedCostUsd)}`,
                          )}
                        </span>
                        <span>
                          {l(
                            `Subagents ${formatTokenCount(sess.subagentTotalTokens)}${sess.subagentCostUsd > 0 ? ` (${formatUsd(sess.subagentCostUsd)})` : ""}`,
                            `子代理群 ${formatTokenCount(sess.subagentTotalTokens)}${sess.subagentCostUsd > 0 ? ` (${formatUsd(sess.subagentCostUsd)})` : ""}`,
                          )}
                        </span>
                      </div>
                    </div>
                  ) : (
                    <div className="obs-radar-foot">
                      <span>{`${sess.harnessLabel} · ${sess.primaryModel ?? "—"}`}</span>
                      <span>{`${sess.callCount} calls · ${formatUsd(sess.estimatedCostUsd)}`}</span>
                    </div>
                  )}
                </button>
              );
            })}
          </div>
        ) : (
          <div className="obs-empty-inline">
            {l(
              "No multi-subagent swarms, error storms, or near-full context runs in this selection.",
              "当前筛选周期内未检测到多子代理蜂群派发、连续报错风暴或上下文临近爆满会话。",
            )}
          </div>
        )}
      </section>

      <section className="obs-panel-card" aria-label={l("Global tool and MCP telemetry", "工具与 MCP 全局调用剖析")}>
        <header className="obs-panel-head">
          <div className="obs-panel-title">
            <Wrench size={14} />
            <strong>{l("Tool & MCP execution profiler", "工具与 MCP 全局调用剖析")}</strong>
            <span className="obs-count-pill">{filteredTools.length}</span>
          </div>

          <div className="obs-seg-group" role="tablist" aria-label={l("Tool category", "工具类别")}>
            <button
              type="button"
              role="tab"
              aria-selected={toolFilter === "all"}
              className={toolFilter === "all" ? "is-active" : ""}
              onClick={() => setToolFilter("all")}
            >
              {l(`All ${tools.length}`, `全部 ${tools.length}`)}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={toolFilter === "mcp"}
              className={toolFilter === "mcp" ? "is-active" : ""}
              onClick={() => setToolFilter("mcp")}
            >
              {l(`MCP ${mcpCount}`, `MCP 工具 ${mcpCount}`)}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={toolFilter === "builtin"}
              className={toolFilter === "builtin" ? "is-active" : ""}
              onClick={() => setToolFilter("builtin")}
            >
              {l("Built-in", "内置工具")}
            </button>
          </div>
        </header>

        {filteredTools.length > 0 ? (
          <div className="obs-table-wrap">
            <div className="obs-tool-row is-head" aria-hidden="true">
              <span>{l("Tool / MCP", "工具 / MCP 名称")}</span>
              <span>{l("Calls", "调用频次")}</span>
              <span>{l("Error Rate", "报错率")}</span>
              <span>{l("Latency P50 / P95", "耗时 P50 / P95")}</span>
              <span className="is-end">{l("Context Payload", "注入上下文载荷")}</span>
            </div>

            <div className="obs-tool-list" role="list">
              {filteredTools.map((tool) => {
                const volPct = Math.max(3, Math.round((tool.callCount / maxToolCalls) * 100));
                const errTone = tool.errorRatePercent >= 15
                  ? "danger"
                  : tool.errorRatePercent >= 5
                    ? "warn"
                    : "good";
                return (
                  <div key={tool.name} className="obs-tool-row" role="listitem">
                    <span className="obs-tool-name">
                      {tool.isMcp ? <PlugZap size={12} /> : <Wrench size={12} />}
                      <code>{tool.name}</code>
                      {tool.isMcp ? <em className="obs-mcp-badge">MCP</em> : null}
                      {tool.harnesses.length > 0 ? (
                        <small>{tool.harnesses.join(" · ")}</small>
                      ) : null}
                    </span>

                    <span className="obs-tool-vol">
                      <span className="obs-mini-track" aria-hidden="true">
                        <i style={{ width: `${volPct}%` } as CSSProperties} />
                      </span>
                      <strong>{formatCompactNumber(tool.callCount)}</strong>
                    </span>

                    <span className="obs-tool-err" data-tone={errTone}>
                      {tool.errorCount > 0
                        ? `${tool.errorRatePercent}% (${tool.errorCount})`
                        : "0%"}
                    </span>

                    <span className="obs-mono-cell">
                      {tool.p50DurationMs !== null
                        ? `${formatShortMs(tool.p50DurationMs)}${tool.p95DurationMs !== null ? ` / ${formatShortMs(tool.p95DurationMs)}` : ""}`
                        : "—"}
                    </span>

                    <strong className="obs-mono-cell is-end">
                      {tool.estimatedOutputTokens > 0
                        ? `~${formatTokenCount(tool.estimatedOutputTokens)}`
                        : "—"}
                    </strong>
                  </div>
                );
              })}
            </div>
          </div>
        ) : (
          <div className="obs-empty-inline">
            {l("No tool execution spans recorded in this filter.", "当前筛选条件下暂无工具执行记录。")}
          </div>
        )}
      </section>
    </div>
  );
}

export function ObservabilityModelsAndGatewayTab({
  modelRows,
  gatewaySnapshot,
  language,
  onFilterByModel,
  onOpenGateway,
}: {
  modelRows: readonly WorkbenchModelSpendRow[];
  gatewaySnapshot?: GatewaySnapshot | null;
  language: LanguageMode;
  onFilterByModel: (model: string) => void;
  onOpenGateway?: () => void;
}): ReactElement {
  const l = (en: string, zh: string) => localize(language, en, zh);

  const gatewayStats = useMemo(() => {
    const reqs = (gatewaySnapshot?.requests ?? []).filter((r) => !r.error && (r.statusCode ?? 200) < 400);
    if (reqs.length === 0) return null;
    const ttfts = reqs
      .map((r) => r.ttftMs)
      .filter((v): v is number => typeof v === "number" && v > 0)
      .sort((a, b) => a - b);
    const speeds = reqs
      .map((r) => r.outputTokensPerSec)
      .filter((v): v is number => typeof v === "number" && v > 0);
    const fallbacks = reqs.filter((r) => r.fallbackUsed).length;

    let sysChars = 0;
    let toolSchemaChars = 0;
    let chatChars = 0;
    let resultChars = 0;
    for (const r of reqs) {
      if (!r.wirePrompt) continue;
      sysChars += r.wirePrompt.systemChars;
      toolSchemaChars += r.wirePrompt.toolSchemaChars;
      chatChars += r.wirePrompt.dialogueChars;
      resultChars += r.wirePrompt.toolResultChars;
    }
    const wireTotal = sysChars + toolSchemaChars + chatChars + resultChars;

    return {
      count: reqs.length,
      p50TtftMs: ttfts.length > 0 ? Math.round(ttfts[Math.floor(ttfts.length * 0.5)]!) : null,
      p95TtftMs: ttfts.length > 0 ? Math.round(ttfts[Math.min(ttfts.length - 1, Math.floor(ttfts.length * 0.95))]!) : null,
      avgTokPerSec: speeds.length > 0 ? Math.round((speeds.reduce((s, v) => s + v, 0) / speeds.length) * 10) / 10 : null,
      fallbacks,
      wireMix: wireTotal > 0
        ? {
            systemPct: Math.round((sysChars / wireTotal) * 100),
            schemasPct: Math.round((toolSchemaChars / wireTotal) * 100),
            dialoguePct: Math.round((chatChars / wireTotal) * 100),
            resultsPct: Math.max(0, 100 - Math.round((sysChars / wireTotal) * 100) - Math.round((toolSchemaChars / wireTotal) * 100) - Math.round((chatChars / wireTotal) * 100)),
          }
        : null,
    };
  }, [gatewaySnapshot?.requests]);

  return (
    <div className="obs-section-stack">
      <section className="obs-panel-card" aria-label={l("Local gateway wire telemetry", "本地模型网关报文级遥测")}>
        <header className="obs-panel-head">
          <div className="obs-panel-title">
            <Radio size={14} />
            <strong>{l("Local Gateway wire telemetry", "本地模型网关报文级实测遥测")}</strong>
          </div>
          {onOpenGateway ? (
            <button type="button" className="obs-link-btn" onClick={onOpenGateway}>
              <span>{l("Open Gateway", "配置网关与路由")}</span>
              <ArrowRight size={12} />
            </button>
          ) : null}
        </header>

        {gatewayStats ? (
          <div className="obs-gw-grid">
            <div className="obs-gw-kpi">
              <span>{l("TTFT P50 / P95", "首字延迟 P50 / P95")}</span>
              <strong>
                {gatewayStats.p50TtftMs !== null
                  ? `${gatewayStats.p50TtftMs}ms / ${gatewayStats.p95TtftMs ?? gatewayStats.p50TtftMs}ms`
                  : "—"}
              </strong>
              <small>{l(`${gatewayStats.count} live requests sampled`, `采样 ${gatewayStats.count} 次网关请求`)}</small>
            </div>

            <div className="obs-gw-kpi">
              <span>{l("Streaming throughput", "平均流式生成速率")}</span>
              <strong>{gatewayStats.avgTokPerSec !== null ? `${gatewayStats.avgTokPerSec} tok/s` : "—"}</strong>
              <small>{l("Post-TTFT token velocity", "首字返回后解码吞吐速度")}</small>
            </div>

            <div className="obs-gw-kpi">
              <span>{l("Auto-failover rescues", "自动切备容灾")}</span>
              <strong>{gatewayStats.fallbacks}</strong>
              <small>{l("Transparent upstream retries", "主通道异常自动无感切备次数")}</small>
            </div>

            <div className="obs-gw-kpi">
              <span>{l("Wire byte structure", "报文字节结构实测")}</span>
              <strong>
                {gatewayStats.wireMix
                  ? l(
                      `Tools ${gatewayStats.wireMix.resultsPct}% · Schemas ${gatewayStats.wireMix.schemasPct}%`,
                      `输出 ${gatewayStats.wireMix.resultsPct}% · 定义 ${gatewayStats.wireMix.schemasPct}%`,
                    )
                  : "—"}
              </strong>
              <small>
                {gatewayStats.wireMix
                  ? l(
                      `System ${gatewayStats.wireMix.systemPct}% · Chat ${gatewayStats.wireMix.dialoguePct}%`,
                      `系统 ${gatewayStats.wireMix.systemPct}% · 对话 ${gatewayStats.wireMix.dialoguePct}%`,
                    )
                  : l("Zero-PII byte counters", "零隐私落盘字节占比")}
              </small>
            </div>
          </div>
        ) : (
          <div className="obs-empty-inline">
            {l(
              "Route Claude Code, Codex, or DeepSeek Harness through the built-in Local Gateway to capture live TTFT, tok/s, and wire-exact prompt byte ratios.",
              "将编码客户端接入内置「本地模型网关」后，此处会额外采集毫秒级首字延迟 TTFT、流式 tok/s 与零隐私报文字节占比（不影响上方全量本地历史会话观测）。",
            )}
          </div>
        )}
      </section>

      <section className="obs-panel-card" aria-label={l("Cross-model spend and efficiency", "跨模型账单与工程效能总表")}>
        <header className="obs-panel-head">
          <div className="obs-panel-title">
            <strong>{l("Cross-model spend & engineering efficiency", "跨模型花费与工程效能评测总表")}</strong>
            <span className="obs-count-pill">{modelRows.length}</span>
          </div>
          <span className="obs-panel-caption">
            {l("Click any model to filter its sessions", "点击任意模型可跳转筛选对应会话")}
          </span>
        </header>

        {modelRows.length > 0 ? (
          <div className="obs-table-wrap">
            <div className="obs-model-row is-head" aria-hidden="true">
              <span>{l("Model", "模型名称")}</span>
              <span>{l("Sess / Prompts", "会话 / 提问")}</span>
              <span>{l("Cost / Prompt", "单问均耗")}</span>
              <span>{l("Steps / Prompt", "平均步数")}</span>
              <span>{l("Clean Turn %", "一次无错率")}</span>
              <span>{l("Avg Turn / Speed", "均耗时 / 速度")}</span>
              <span className="is-end">{l("Est. Cost (Saved)", "估算花费 (缓存省)")}</span>
            </div>

            <div className="obs-tool-list" role="list">
              {modelRows.map((row) => {
                const dur = formatShortMs(row.avgTurnDurationMs);
                return (
                  <button
                    key={row.model}
                    type="button"
                    role="listitem"
                    className="obs-model-row is-interactive"
                    onClick={() => onFilterByModel(row.model)}
                  >
                    <span className="obs-tool-name">
                      <i className="workbench-model-dot" data-tone={row.tone} aria-hidden="true" />
                      <code>{row.model}</code>
                    </span>

                    <span className="obs-mono-cell">
                      {`${row.sessionCount} / ${formatCompactNumber(row.callCount)}`}
                    </span>

                    <span className="obs-mono-cell">
                      {row.avgCostPerPromptUsd !== null
                        ? l(`${formatUsd(row.avgCostPerPromptUsd)}/p`, `${formatUsd(row.avgCostPerPromptUsd)}/问`)
                        : "—"}
                    </span>

                    <span className="obs-mono-cell">
                      {row.avgStepsPerPrompt !== null
                        ? l(`${row.avgStepsPerPrompt} steps`, `${row.avgStepsPerPrompt} 步`)
                        : "—"}
                    </span>

                    <span className="obs-mono-cell">
                      {row.cleanTurnPercent !== null ? `${row.cleanTurnPercent}%` : "—"}
                    </span>

                    <span className="obs-mono-cell">
                      {dur ?? "—"}
                      {row.gatewayAvgTokPerSec !== null ? ` · ${row.gatewayAvgTokPerSec}t/s` : ""}
                    </span>

                    <span className="obs-mono-cell is-end">
                      <strong>{formatUsd(row.estimatedCostUsd)}</strong>
                      {row.cacheSavingsUsd > 0 ? (
                        <em className="obs-saved-inline">{` (-${formatUsd(row.cacheSavingsUsd)})`}</em>
                      ) : null}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        ) : (
          <div className="obs-empty-inline">
            {l("No model usage recorded in this period.", "当前周期暂无模型调用明细。")}
          </div>
        )}
      </section>
    </div>
  );
}
