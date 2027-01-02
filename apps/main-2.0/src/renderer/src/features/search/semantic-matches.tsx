import { useEffect, useState } from "react";
import type { ReactElement } from "react";
import type { SessionSearchResult } from "../../../../core/types";
import type { SimilarRequest } from "../../../../shared/ipc/similar-sessions";
import { resolveDateRange } from "../../date-range";
import { localize } from "../../language";
import type { SessionsPageModel } from "../sessions/sessions-page";
import { resolveSearchScope } from "./search-scope";

/** With this many sessions that contain every word, others are not needed. */
const ENOUGH_RESULTS = 5;

/** Local sessions that asked something with the same meaning, added below the results when few contain every word. */
export function SemanticMatches({ model, renderRows }: {
  model: SessionsPageModel;
  renderRows(sessions: SessionSearchResult[]): ReactElement;
}): ReactElement | null {
  const scope = resolveSearchScope(model.environmentId, model.projectPath, model.projectEnvironmentId);
  const query = model.query.trim();
  const wanted = query !== "" && model.sessionTotalCount < ENOUGH_RESULTS && !model.bulkSelectionActive
    && !scope.projectEnvironmentConflict && (!scope.environmentId || scope.environmentId === "local");
  const request: SimilarRequest = {
    query, source: model.source, projectPath: scope.projectPath, tag: model.tag,
    origin: model.origin, invocationSurface: model.invocationSurface, visibility: "default",
    liveStatus: model.liveStatus === "all" ? undefined : model.liveStatus,
    liveSessionKeys: model.liveStatus === "all" || model.liveDetectionFailed ? undefined : [...model.liveSessionKeys],
    exclude: [...model.sessions, ...model.partialMatches ?? []].map((session) => session.sessionKey),
  };
  // A relative range resolves to a new time on every render, so it is resolved when the request is sent.
  const key = wanted ? JSON.stringify([request, model.dateRange, model.customDateRange]) : null;
  const [reply, setReply] = useState<{ key: string; sessions: SessionSearchResult[] | null }>();
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!key) return;
    let current = true;
    const [filters, dateRange, customDateRange] = JSON.parse(key) as [SimilarRequest, typeof model.dateRange, typeof model.customDateRange];
    const range = customDateRange
      ? { dateFrom: customDateRange.dayStart, dateTo: customDateRange.dayEndExclusive - 1 }
      : resolveDateRange(dateRange);
    void window.sessionSearch.similarSessions({ ...filters, ...range }).then(
      (matches) => current && setReply({
        key, sessions: matches.map(({ session, hit }) => ({ ...session, matchHits: [hit], messageMatchCount: 1 })),
      }),
      () => current && setReply({ key, sessions: null }),
    );
    return () => { current = false; };
  }, [key, attempt]);

  if (!key || reply?.key !== key || reply.sessions?.length === 0) return null;
  return (
    <section className="semantic-matches">
      {reply.sessions ? (
        <>
          <div className="semantic-matches-head">
            {model.sessions.length + (model.partialMatches?.length ?? 0) > 0
              ? localize(model.language, "Sessions with a similar meaning", "意思相近的会话")
              : localize(model.language, "No session contains these words. These have a similar meaning.", "没有会话包含这些词，以下意思相近")}
          </div>
          {renderRows(reply.sessions)}
        </>
      ) : (
        <div className="semantic-matches-head" role="alert">
          {localize(model.language, "Could not look for sessions with a similar meaning.", "没能查找意思相近的会话。")}
          <button type="button" onClick={() => { setReply(undefined); setAttempt(attempt + 1); }}>{localize(model.language, "Retry", "重试")}</button>
        </div>
      )}
    </section>
  );
}
