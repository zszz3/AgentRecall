import { useEffect, useRef, useState } from "react";
import type { SemanticIndexStatus, SimilarRequest, SimilarResult } from "../../../../shared/ipc/similar-sessions";
import type { SessionsPageActions, SessionsPageModel } from "../sessions/sessions-page";
import { resolveDateRange } from "../../date-range";
import { resolveSearchScope } from "./search-scope";

type Props = { model: SessionsPageModel; openMatch: SessionsPageActions["openMatch"] };

export function SimilarSessions({ model, openMatch }: Props) {
  const scope = resolveSearchScope(model.environmentId, model.projectPath, model.projectEnvironmentId);
  const visibility = model.visibility ?? "default";
  if (scope.projectEnvironmentConflict || (scope.environmentId && scope.environmentId !== "local")) return null;
  if (visibility !== "default") return null;
  const request = {
    query: model.query.trim(), source: model.source, projectPath: scope.projectPath, tag: model.tag,
    origin: model.origin, invocationSurface: model.invocationSurface, visibility,
    liveStatus: model.liveStatus === "all" ? undefined : model.liveStatus,
    liveSessionKeys: model.liveStatus === "all" || model.liveDetectionFailed ? undefined : [...model.liveSessionKeys],
    exclude: model.sessions.map(session => session.sessionKey),
  };
  return <Panel key={JSON.stringify([request, model.dateRange, model.customDateRange, model.environmentId])}
    model={model} openMatch={openMatch} request={request} />;
}

function Panel({ model, openMatch, request }: Props & { request: SimilarRequest }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [result, setResult] = useState<SimilarResult>();
  const [index, setIndex] = useState<SemanticIndexStatus>();
  const generation = useRef(0);
  const zh = model.language === "zh";
  const api = window.sessionSearch;

  useEffect(() => {
    if (!open) return;
    const unsubscribe = api.onSemanticIndexStatus(setIndex);
    void api.semanticIndex("status").then(setIndex, () => console.error("Could not read the semantic index status"));
    return () => {
      unsubscribe();
      // A collapse or scope change makes any pending reply stale.
      generation.current++;
    };
  }, [api, open]);

  async function search() {
    const current = ++generation.current;
    setBusy(true);
    setFailed(false);
    try {
      const range = model.customDateRange
        ? { dateFrom: model.customDateRange.dayStart, dateTo: model.customDateRange.dayEndExclusive - 1 }
        : resolveDateRange(model.dateRange);
      const value = await api.similarSessions({ ...request, ...range });
      if (current === generation.current) setResult(value);
    } catch {
      if (current === generation.current) setFailed(true);
    } finally {
      if (current === generation.current) setBusy(false);
    }
  }

  const indexNote = index?.phase === "off"
    ? (zh ? "开启「设置 → AI → 本机语义索引」后可按意思推荐" : "Turn on Settings → AI → Local semantic index to match by meaning")
    : index?.phase === "downloading" ? (zh ? "正在下载语义模型，暂时只按字词推荐" : "Downloading the semantic model; matching terms for now")
    : index?.phase === "indexing" ? (zh ? `语义索引 ${index.done}/${index.total}，未完成部分只按字词推荐` : `Semantic index ${index.done}/${index.total}; the rest match by terms`)
    : index?.phase === "failed" ? (zh ? "语义索引未完成，可在「设置 → AI」重试" : "Semantic index incomplete; retry in Settings → AI")
    : "";

  return <section className="similar-sessions">
    <button type="button" aria-expanded={open} onClick={() => {
      setOpen(!open);
      if (!open) void search();
      else {
        setResult(undefined);
        setBusy(false);
      }
    }}>{open ? "▾ " : "▸ "}{zh ? "相似会话 · 仅本机" : "Similar sessions · Local only"}</button>
    {open && <>
      <div className="similar-controls">
        {busy ? <span role="status">{zh ? "正在搜索…" : "Searching…"}</span>
          : <button type="button" onClick={() => void search()}>{zh ? "重新搜索" : "Search again"}</button>}
        {indexNote && <span>{indexNote}</span>}
      </div>
      {failed && <div role="alert">{zh ? "相似检索失败，请重试。" : "Similar search failed. Please retry."}</div>}
      {result && <span>{result.semantic ? (zh ? "字词 + 语义" : "Terms + semantic") : (zh ? "字词匹配" : "Term matches")}
        {result.matches.length ? (zh ? " · 按相似度推荐，不要求精确命中" : " · Suggestions, not exact matches")
          : (zh ? " · 没有足够相似的会话" : " · No sufficiently similar sessions")}</span>}
      {result?.matches.map(({ session, hit }) => <button type="button" className="similar-match" key={session.sessionKey}
        onClick={() => openMatch(session, hit)}>
        <strong>{session.displayTitle}</strong><span>{hit.snippet}</span>
      </button>)}
    </>}
  </section>;
}
