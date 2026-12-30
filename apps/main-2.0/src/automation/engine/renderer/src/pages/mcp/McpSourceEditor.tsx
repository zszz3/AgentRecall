import { useEffect, useRef, useState } from "react";
import { FileJson, KeyRound, LogOut, PlugZap, RotateCw, Save, Trash2, Wifi } from "lucide-react";
import type { Language } from "../../app/language";
import { APP_SAVE_REQUEST_EVENT } from "../../app/save-shortcut";
import { InlineStatus, WorkbenchSection } from "../../ui/workbench/Workbench";
import type { useMcpRegistry } from "./useMcpRegistry";
import { McpJsonEdit } from "./McpJsonEdit";
import { McpReferenceEditor } from "./McpReferenceEditor";

function parseMcpArgs(text: string): string[] {
  const args: string[] = [];
  let current = "";
  let hasToken = false;
  let justClosedQuote = false;
  let quote: '"' | "'" | null = null;

  for (const ch of text) {
    if (quote !== null) {
      if (ch === quote) {
        quote = null;
        justClosedQuote = true;
      } else {
        current += ch;
      }
      continue;
    }

    if (/\s/.test(ch)) {
      if (hasToken) {
        args.push(current);
        current = "";
        hasToken = false;
      }
      justClosedQuote = false;
      continue;
    }

    if (ch === '"') {
      quote = '"';
      hasToken = true;
      justClosedQuote = false;
      continue;
    }

    if (ch === "'" && (!hasToken || current.endsWith("=") || justClosedQuote)) {
      quote = "'";
      hasToken = true;
      justClosedQuote = false;
      continue;
    }

    current += ch;
    hasToken = true;
    justClosedQuote = false;
  }

  if (hasToken) {
    args.push(current);
  }
  return args;
}

function formatMcpArgs(args: string[]): string {
  return args
    .map((arg) => {
      if (arg.length === 0) return '""';
      if (!/[\s"']/.test(arg)) return arg;
      if (!arg.includes('"')) return `"${arg}"`;
      if (!arg.includes("'")) return `'${arg}'`;
      return arg
        .split(/(")/)
        .filter((part) => part.length > 0)
        .map((part) => (part === '"' ? `'"'` : `"${part}"`))
        .join("");
    })
    .join(" ");
}

function argsEqual(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

/** Edits the connection of a server that AgentRecall itself runs and passes on to connected agents. */
export function McpSourceEditor({ language, model }: { language: Language; model: ReturnType<typeof useMcpRegistry> }) {
  const zh = language === "zh";
  const [jsonEditOpen, setJsonEditOpen] = useState(false);
  useEffect(() => {
    const handler = (event: BeforeUnloadEvent) => {
      if (!model.dirty) return;
      event.preventDefault();
    };
    window.addEventListener("beforeunload", handler);
    return () => window.removeEventListener("beforeunload", handler);
  }, [model.dirty]);
  useEffect(() => {
    const save = () => {
      if (model.dirty && model.draft) void model.save();
    };
    window.addEventListener(APP_SAVE_REQUEST_EVENT, save);
    return () => window.removeEventListener(APP_SAVE_REQUEST_EVENT, save);
  }, [model.dirty, model.draft, model.save]);
  const draft = model.draft;
  const [argsText, setArgsText] = useState(() => (draft ? formatMcpArgs(draft.args) : ""));
  const lastDraftIdRef = useRef(draft?.id);
  const lastSyncedArgsRef = useRef<string[] | undefined>(draft?.args);
  useEffect(() => {
    const nextId = draft?.id;
    const nextArgs = draft?.args;
    if (nextId !== lastDraftIdRef.current) {
      lastDraftIdRef.current = nextId;
      lastSyncedArgsRef.current = nextArgs;
      setArgsText(nextArgs ? formatMcpArgs(nextArgs) : "");
      return;
    }
    if (!nextArgs) {
      if (lastSyncedArgsRef.current !== undefined) {
        lastSyncedArgsRef.current = undefined;
        setArgsText("");
      }
      return;
    }
    if (!lastSyncedArgsRef.current || !argsEqual(nextArgs, lastSyncedArgsRef.current)) {
      lastSyncedArgsRef.current = nextArgs;
      setArgsText(formatMcpArgs(nextArgs));
    }
  }, [draft?.id, draft?.args]);
  if (!draft) return null;
  return (
    <div className="mcp-source-editor">
      <div className="mcp-source-actions">
        <InlineStatus
          tone={
            model.busy === "test" || model.busy === "restart"
              ? "busy"
              : draft.runtimeState?.state === "running" || draft.status === "connected"
                ? "success"
                : draft.runtimeState?.state === "error" || draft.status === "error"
                  ? "danger"
                  : "muted"
          }
        >
          {model.busy === "restart"
            ? zh
              ? "重启中"
              : "Restarting"
            : model.busy === "test"
              ? zh
                ? "连接中"
                : "Connecting"
              : draft.runtimeState?.state === "running"
                ? draft.runtimeState.transportMode === "sse"
                  ? zh
                    ? "常驻运行 · SSE"
                    : "Active · SSE"
                  : zh
                    ? "常驻运行"
                    : "Active"
                : draft.status === "connected"
                  ? zh
                    ? "已连接"
                    : "Connected"
                  : draft.status === "error"
                    ? zh
                      ? "连接失败"
                      : "Connection failed"
                    : zh
                      ? "未测试"
                      : "Not tested"}
        </InlineStatus>
        <button
          className="control-btn compact secondary"
          type="button"
          disabled={Boolean(model.busy)}
          onClick={() => setJsonEditOpen(true)}
        >
          <FileJson size={13} />
          JSON
        </button>
        <button
          className="control-btn compact danger"
          type="button"
          disabled={Boolean(model.busy)}
          onClick={() => {
            if (
              window.confirm(
                zh
                  ? `删除 ${draft.name}？`
                  : `Delete ${draft.name}?`,
              )
            )
              void model.remove();
          }}
        >
          <Trash2 size={13} />
          {zh ? "删除" : "Delete"}
        </button>
        {draft.enabled && !model.dirty ? (
          <button
            className="control-btn compact secondary"
            type="button"
            disabled={Boolean(model.busy)}
            onClick={() => void model.restart()}
          >
            <RotateCw size={13} />
            {model.busy === "restart"
              ? zh
                ? "重启中"
                : "Restarting"
              : zh
                ? "重启连接"
                : "Restart"}
          </button>
        ) : null}
        <button
          className="control-btn compact secondary"
          type="button"
          disabled={Boolean(model.busy)}
          onClick={() => void model.test()}
        >
          <Wifi size={13} />
          {model.busy === "test"
            ? zh
              ? "测试中"
              : "Testing"
            : zh
              ? "测试连接"
              : "Test"}
        </button>
        <button
          className="control-btn compact is-active"
          type="button"
          disabled={Boolean(model.busy)}
          onClick={() => void model.save()}
        >
          <Save size={13} />
          {model.busy === "save"
            ? zh
              ? "保存中"
              : "Saving"
            : zh
              ? "保存"
              : "Save"}
        </button>
      </div>
      {model.error ? <div className="workbench-error" role="alert">{model.error}</div> : null}
      <WorkbenchSection
        title={zh ? "连接配置" : "Connection"}
        description={
          zh
            ? "选择传输方式并配置启动命令或远程地址。"
            : "Choose a transport and configure a command or remote endpoint."
        }
      >
        <div className="workbench-form-grid">
          <label>
            <span>{zh ? "名称" : "Name"}</span>
            <input
              value={draft.name}
              onChange={(event) =>
                model.update({ ...draft, name: event.target.value })
              }
            />
          </label>
          <label>
            <span>{zh ? "传输方式" : "Transport"}</span>
            <span className="workbench-segmented">
              <button
                type="button"
                className={
                  draft.transport === "stdio" ? "is-active" : ""
                }
                onClick={() =>
                  model.update({ ...draft, transport: "stdio" })
                }
              >
                STDIO
              </button>
              <button
                type="button"
                className={
                  draft.transport === "http" ? "is-active" : ""
                }
                onClick={() =>
                  model.update({ ...draft, transport: "http" })
                }
              >
                HTTP
              </button>
            </span>
          </label>
            <label>
              <span>{zh ? "工具暴露模式" : "Exposure mode"}</span>
              <span className="workbench-segmented">
                <button
                  type="button"
                  className={(draft.exposureMode ?? "indexed") === "indexed" ? "is-active" : ""}
                  onClick={() =>
                    model.update({ ...draft, exposureMode: "indexed" })
                  }
                >
                  {zh ? "按需索引" : "Indexed"}
                </button>
                <button
                  type="button"
                  className={draft.exposureMode === "direct" ? "is-active" : ""}
                  onClick={() =>
                    model.update({ ...draft, exposureMode: "direct" })
                  }
                >
                  {zh ? "直接暴露" : "Direct"}
                </button>
              </span>
            </label>
          {draft.transport === "stdio" ? (
            <>
              <label>
                <span>{zh ? "启动命令" : "Command"}</span>
                <input
                  placeholder="npx"
                  value={draft.command ?? ""}
                  onChange={(event) =>
                    model.update({
                      ...draft,
                      command: event.target.value,
                    })
                  }
                />
              </label>
              <label>
                <span>{zh ? "参数" : "Arguments"}</span>
                <input
                  placeholder="-y @modelcontextprotocol/server-filesystem"
                  value={argsText}
                  onChange={(event) => {
                    const nextText = event.target.value;
                    setArgsText(nextText);
                    const parsed = parseMcpArgs(nextText);
                    if (!argsEqual(parsed, draft.args)) {
                      lastSyncedArgsRef.current = parsed;
                      model.update({
                        ...draft,
                        args: parsed,
                      });
                    }
                  }}
                  onBlur={() => {
                    const parsed = parseMcpArgs(argsText);
                    setArgsText(formatMcpArgs(parsed));
                    if (
                      !argsEqual(parsed, draft.args) &&
                      (!lastSyncedArgsRef.current || !argsEqual(parsed, lastSyncedArgsRef.current))
                    ) {
                      lastSyncedArgsRef.current = parsed;
                      model.update({
                        ...draft,
                        args: parsed,
                      });
                    }
                  }}
                />
              </label>
            </>
          ) : (
            <label className="is-wide">
              <span>URL</span>
              <input
                placeholder="http://127.0.0.1:3000/mcp"
                value={draft.url ?? ""}
                onChange={(event) =>
                  model.update({ ...draft, url: event.target.value })
                }
              />
            </label>
          )}
        </div>
        {draft.lastError ? (
          <div className="mcp-inline-error">
            <PlugZap size={14} />
            <span>{draft.lastError}</span>
          </div>
        ) : null}
      </WorkbenchSection>
          {draft.transport === "http" ? (
            <WorkbenchSection
              title={zh ? "OAuth 2.1 集中授权" : "Centralized OAuth 2.1"}
              description={
                zh
                  ? "在 AgentRecall 内完成一次 OAuth 登录，令牌加密保存在本机并自动刷新，所有接入的 Agent 共享认证态。"
                  : "Sign in once via OAuth in AgentRecall; encrypted tokens refresh automatically and are shared across all connected agents."
              }
              action={
                <div style={{ display: "flex", gap: 6 }}>
                  <button
                    type="button"
                    className="control-btn compact secondary"
                    disabled={Boolean(model.busy) || model.dirty || !draft.url?.trim()}
                    onClick={() => void model.authorizeOAuth()}
                  >
                    <KeyRound size={13} />
                    {model.busy === "oauth"
                      ? (zh ? "等待浏览器授权…" : "Authorizing…")
                      : draft.secretSummary?.oauth.status === "authorized"
                        ? (zh ? "重新授权" : "Re-authorize")
                        : (zh ? "OAuth 授权登录" : "Sign in with OAuth")}
                  </button>
                  {draft.secretSummary?.oauth.status === "authorized" ? (
                    <button
                      type="button"
                      className="control-btn compact danger"
                      disabled={Boolean(model.busy)}
                      onClick={() => void model.revokeOAuth()}
                    >
                      <LogOut size={13} />
                      {zh ? "清除授权" : "Sign out"}
                    </button>
                  ) : null}
                </div>
              }
            >
              <InlineStatus
                tone={draft.secretSummary?.oauth.status === "authorized" ? "success" : "muted"}
              >
                {draft.secretSummary?.oauth.status === "authorized"
                  ? (zh
                      ? `已授权${draft.secretSummary.oauth.scope ? ` · ${draft.secretSummary.oauth.scope}` : ""}`
                      : `Authorized${draft.secretSummary.oauth.scope ? ` · ${draft.secretSummary.oauth.scope}` : ""}`)
                  : model.dirty
                    ? (zh ? "请先保存 URL 后再发起 OAuth 授权" : "Save the URL before starting OAuth sign-in")
                    : (zh ? "未配置 OAuth 授权（静态请求头或免鉴权服务可忽略）" : "Not signed in with OAuth (optional for static-header or public servers)")}
              </InlineStatus>
            </WorkbenchSection>
          ) : null}
          <McpReferenceEditor
            key={draft.id}
            language={language}
            isHttp={draft.transport === "http"}
            references={draft.transport === "http" ? (draft.headers ?? {}) : draft.env}
            storedSecretKeys={
              draft.transport === "http"
                ? (draft.secretSummary?.headerKeys ?? [])
                : (draft.secretSummary?.envKeys ?? [])
            }
            missingHostEnvVars={draft.secretSummary?.missingHostEnvVars ?? []}
            secretsDisabled={Boolean(model.busy) || model.dirty}
            needsSaveForSecrets={model.dirty}
            onSaveSecret={(key, value) =>
              model.saveSecret(draft.transport === "http" ? "header" : "env", key, value)
            }
            onDeleteSecret={(key) =>
              model.deleteSecret(draft.transport === "http" ? "header" : "env", key)
            }
            onChange={(next) =>
              model.update(
                draft.transport === "http"
                  ? { ...draft, headers: next }
                  : { ...draft, env: next },
              )
            }
          />
      {jsonEditOpen ? (
        <McpJsonEdit key={draft.id} language={language} server={draft} onClose={() => setJsonEditOpen(false)} onApply={model.update} />
      ) : null}
    </div>
  );
}
