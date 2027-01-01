import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { CSSProperties, ReactElement } from "react";
import { createPortal } from "react-dom";
import { Search, X } from "lucide-react";
import { formatTokenCount } from "../../format-count";
import { localize, type LanguageMode } from "../../language";
import type { AnimatedPresenceState } from "../../ui/use-animated-presence";
import {
  formatSharePercent,
  formatUsdExact,
  type QuotaPoolRow,
  type WorkbenchPrimaryMetric,
} from "./workbench-economics";

export interface WorkbenchModalSpendItem {
  key: string;
  name: string;
  fullPath: string;
  count: string;
  totalTokens: number;
  estimatedCostUsd: number;
  cacheHitPercent: number | null;
  cacheTone: "good" | "neutral" | "low";
  rawCostSharePercent: number;
  rawTokenSharePercent: number;
  isUnpriced: boolean;
  isMutedSlot: boolean;
  chartSlot: string;
  onClick?: () => void;
}

export interface WorkbenchDetailModalProps {
  mode: "pool" | "spend";
  title: string;
  subtitle?: string;
  language: LanguageMode;
  primaryMetric: WorkbenchPrimaryMetric;
  poolRows?: readonly QuotaPoolRow[];
  spendRows?: readonly WorkbenchModalSpendItem[];
  quotaLoading?: boolean;
  formatSecondaryCell?: (row: QuotaPoolRow) => string;
  onRefreshQuotas?: () => void;
  onShowGateway?: () => void;
  onClose: () => void;
  animationState?: AnimatedPresenceState;
}

const FOCUSABLE_SELECTOR = [
  "button:not([disabled])",
  "input:not([disabled])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "a[href]",
  "[tabindex]:not([tabindex='-1'])",
].join(", ");

/** Searchable full-list modal for Workbench spend/usage items or quota pool accounts. */
export function WorkbenchDetailModal({
  mode,
  title,
  subtitle,
  language,
  primaryMetric,
  poolRows = [],
  spendRows = [],
  quotaLoading = false,
  formatSecondaryCell,
  onRefreshQuotas,
  onShowGateway,
  onClose,
  animationState,
}: WorkbenchDetailModalProps): ReactElement | null {
  const l = (en: string, zh: string) => localize(language, en, zh);
  const titleId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const isTokensMode = primaryMetric === "tokens";

  useEffect(() => {
    const previouslyFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    searchRef.current?.focus({ preventScroll: true });

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
        return;
      }
      if (event.key !== "Tab" || !dialogRef.current) return;
      const focusable = [...dialogRef.current.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)]
        .filter((el) => el.offsetParent !== null || el === document.activeElement);
      if (focusable.length === 0) return;
      const first = focusable[0]!;
      const last = focusable[focusable.length - 1]!;
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };

    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      previouslyFocused?.focus?.({ preventScroll: true });
    };
  }, [onClose]);

  const needle = query.trim().toLowerCase();

  const filteredPool = useMemo(() => {
    if (!needle) return poolRows;
    return poolRows.filter((row) =>
      [row.name, row.sublabel ?? "", row.statusLabel, row.fiveHourLabel, row.sevenDayLabel]
        .some((text) => text.toLowerCase().includes(needle)),
    );
  }, [needle, poolRows]);

  const filteredSpend = useMemo(() => {
    if (!needle) return spendRows;
    return spendRows.filter((row) =>
      [row.name, row.fullPath, row.count].some((text) => text.toLowerCase().includes(needle)),
    );
  }, [needle, spendRows]);

  const shownCount = mode === "pool" ? filteredPool.length : filteredSpend.length;
  const totalCount = mode === "pool" ? poolRows.length : spendRows.length;

  const modal = (
    <div
      className="workbench-modal-backdrop"
      data-state={animationState}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        className="workbench-modal-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
      >
        <header className="workbench-modal-head">
          <div className="workbench-modal-title-group">
            <h3 id={titleId}>{title}</h3>
            {subtitle ? <span className="workbench-modal-subtitle">{subtitle}</span> : null}
          </div>
          <button
            type="button"
            className="workbench-icon-button"
            onClick={onClose}
            aria-label={l("Close", "关闭")}
          >
            <X size={15} />
          </button>
        </header>

        <div className="workbench-modal-toolbar">
          <label className="workbench-modal-search">
            <Search size={13} aria-hidden="true" />
            <input
              ref={searchRef}
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={mode === "pool"
                ? l("Search accounts, models or status…", "搜索账号、模型或状态…")
                : l("Search full model name or project path…", "搜索完整模型名或项目路径…")}
              aria-label={l("Filter list", "筛选列表")}
            />
          </label>
          <span className="workbench-modal-count">
            {needle
              ? l(`${shownCount} / ${totalCount}`, `${shownCount} / ${totalCount}`)
              : l(`${totalCount} items`, `共 ${totalCount} 项`)}
          </span>
        </div>

        <div className="workbench-modal-body" role="list">
          {shownCount === 0 ? (
            <p className="workbench-modal-empty">{l("No matching entries.", "没有匹配的结果。")}</p>
          ) : mode === "pool" ? (
            filteredPool.map((row) => {
              const primaryTone = row.fiveHourTone ?? row.tone;
              const secondaryText = formatSecondaryCell ? formatSecondaryCell(row) : row.sevenDayLabel;
              return (
                <div key={row.id} className="workbench-modal-row is-pool" role="listitem">
                  <div className="workbench-modal-row-main">
                    <span className="workbench-modal-row-title">
                      <i className="workbench-pool-dot" data-source={row.dotSource} aria-hidden="true" />
                      <span>{row.name}</span>
                    </span>
                    {row.sublabel ? <code className="workbench-modal-row-path">{row.sublabel}</code> : null}
                  </div>
                  <span className={`workbench-pill is-compact tone-${row.tone}`}>{row.statusLabel}</span>
                  <span className="workbench-modal-row-metric">
                    {row.quotaStyle === "meter" && row.fiveHourPercent !== null ? (
                      <span className="workbench-pool-meter">
                        <span className="workbench-pool-track" aria-hidden="true">
                          <i className={`tone-${primaryTone}`} style={{ width: `${row.fiveHourPercent}%` } as CSSProperties} />
                        </span>
                        <strong className={`tone-${primaryTone}`}>{row.fiveHourLabel}</strong>
                      </span>
                    ) : (
                      <span className={row.quotaStyle === "balance" || row.quotaStyle === "unlimited" ? `workbench-pool-balance tone-${primaryTone}` : `workbench-pool-model tone-${primaryTone}`}>
                        {row.fiveHourLabel}
                      </span>
                    )}
                  </span>
                  <span className="workbench-modal-row-end">
                    {row.issueKind === "auth_error" && onShowGateway ? (
                      <button
                        type="button"
                        className="workbench-pool-action-btn is-danger"
                        onClick={() => {
                          onShowGateway();
                          onClose();
                        }}
                      >
                        {l("Gateway", "前往网关")}
                      </button>
                    ) : row.issueKind === "needs_refresh" && onRefreshQuotas ? (
                      <button
                        type="button"
                        className="workbench-pool-action-btn"
                        disabled={quotaLoading}
                        onClick={() => onRefreshQuotas()}
                      >
                        {l("Refresh", "刷新")}
                      </button>
                    ) : (
                      <span className={`workbench-pool-cell${row.sevenDayTone ? ` tone-${row.sevenDayTone}` : ""}`}>
                        {secondaryText}
                      </span>
                    )}
                  </span>
                </div>
              );
            })
          ) : (
            filteredSpend.map((row) => {
              const activeShare = isTokensMode ? row.rawTokenSharePercent : row.rawCostSharePercent;
              const shareText = !isTokensMode && row.isUnpriced ? "—" : formatSharePercent(activeShare);
              const costText = row.isUnpriced
                ? l("Unpriced", "未定价")
                : formatUsdExact(row.estimatedCostUsd);
              return (
                <button
                  key={row.key}
                  type="button"
                  className="workbench-modal-row is-spend"
                  role="listitem"
                  disabled={!row.onClick}
                  onClick={() => {
                    if (!row.onClick) return;
                    row.onClick();
                    onClose();
                  }}
                >
                  <div className="workbench-modal-row-main">
                    <span className="workbench-modal-row-title">
                      <i className="workbench-model-dot" data-chart={row.chartSlot} aria-hidden="true" />
                      <code>{row.fullPath || row.name}</code>
                    </span>
                    <span className="workbench-modal-row-meta">{row.count}</span>
                  </div>
                  <span className={`workbench-model-cell${isTokensMode ? " is-primary-metric" : ""}`}>
                    {formatTokenCount(row.totalTokens)}
                    {row.cacheHitPercent !== null ? (
                      <em className="workbench-model-cache" data-tone={row.cacheTone}>{` (${row.cacheHitPercent}%)`}</em>
                    ) : null}
                  </span>
                  <span className="workbench-modal-row-share">{shareText}</span>
                  <strong className={`workbench-model-cost is-end${row.isUnpriced ? " is-unpriced" : ""}${isTokensMode ? " is-secondary-metric" : ""}`}>
                    {costText}
                  </strong>
                </button>
              );
            })
          )}
        </div>
      </div>
    </div>
  );

  if (typeof document === "undefined") return null;
  return createPortal(modal, document.body);
}
