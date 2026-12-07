import { useEffect, useRef, useState } from "react";
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent, ReactElement, ReactNode } from "react";
import { localize, type LanguageMode } from "../../language";

const DETAIL_WIDTH_STORAGE_KEY = "agentrecall.session-detail-width";
const DEFAULT_DETAIL_WIDTH = 1040;
const MIN_DETAIL_WIDTH = 420;
const MAX_DETAIL_WIDTH = 1200;
const DETAIL_WIDTH_KEYBOARD_STEP = 16;

function detailWidthLimit(): number {
  if (typeof window === "undefined") return MAX_DETAIL_WIDTH;
  return Math.max(MIN_DETAIL_WIDTH, Math.min(MAX_DETAIL_WIDTH, window.innerWidth - 20));
}

function clampDetailWidth(width: number): number {
  return Math.min(Math.max(width, MIN_DETAIL_WIDTH), detailWidthLimit());
}

function readStoredDetailWidth(): number {
  if (typeof window === "undefined") return DEFAULT_DETAIL_WIDTH;
  try {
    const stored = Number(window.localStorage.getItem(DETAIL_WIDTH_STORAGE_KEY));
    return clampDetailWidth(Number.isFinite(stored) && stored > 0 ? stored : DEFAULT_DETAIL_WIDTH);
  } catch {
    return DEFAULT_DETAIL_WIDTH;
  }
}

function persistDetailWidth(width: number): void {
  try {
    window.localStorage.setItem(DETAIL_WIDTH_STORAGE_KEY, String(Math.round(width)));
  } catch {
    // Width persistence is a convenience; private or unavailable storage should not affect resizing.
  }
}

/**
 * Backdrop and resizable side sheet of the session detail view. The sheet owns
 * the persisted width and the pointer/keyboard resize lifecycle, so width
 * changes while dragging re-render only the sheet, not the conversation passed
 * as `children`.
 */
export function DetailSheet({
  backdropClassName,
  docked = false,
  language,
  onClose,
  children,
}: {
  backdropClassName: string;
  docked?: boolean;
  language: LanguageMode;
  onClose: () => void;
  children: ReactNode;
}): ReactElement {
  const detailRef = useRef<HTMLElement>(null);
  const resizeRef = useRef<{
    onMove: (event: PointerEvent) => void;
    onStop: () => void;
    previousUserSelect: string;
    previousCursor: string;
    frameId: number | null;
    pendingWidth: number | null;
  } | null>(null);
  const [detailWidth, setDetailWidth] = useState(readStoredDetailWidth);
  const widthRef = useRef(detailWidth);
  widthRef.current = detailWidth;
  const [resizing, setResizing] = useState(false);

  const stopResizing = () => {
    const activeResize = resizeRef.current;
    if (!activeResize) return;
    if (activeResize.frameId !== null) window.cancelAnimationFrame(activeResize.frameId);
    const finalWidth = activeResize.pendingWidth ?? widthRef.current;
    if (activeResize.pendingWidth !== null) {
      widthRef.current = finalWidth;
      setDetailWidth(finalWidth);
    }
    document.removeEventListener("pointermove", activeResize.onMove);
    document.removeEventListener("pointerup", activeResize.onStop);
    window.removeEventListener("blur", activeResize.onStop);
    resizeRef.current = null;
    setResizing(false);
    document.body.style.userSelect = activeResize.previousUserSelect;
    document.body.style.cursor = activeResize.previousCursor;
    persistDetailWidth(finalWidth);
  };

  const startResizing = (event: ReactPointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    const panelRight = detailRef.current?.getBoundingClientRect().right ?? window.innerWidth - 10;
    const onMove = (moveEvent: PointerEvent) => {
      const active = resizeRef.current;
      if (!active) return;
      active.pendingWidth = clampDetailWidth(panelRight - moveEvent.clientX);
      if (active.frameId !== null) return;
      active.frameId = window.requestAnimationFrame(() => {
        const current = resizeRef.current;
        if (!current) return;
        current.frameId = null;
        if (current.pendingWidth !== null) {
          widthRef.current = current.pendingWidth;
          setDetailWidth(current.pendingWidth);
          current.pendingWidth = null;
        }
      });
    };
    const onStop = () => stopResizing();
    resizeRef.current = {
      onMove,
      onStop,
      previousUserSelect: document.body.style.userSelect,
      previousCursor: document.body.style.cursor,
      frameId: null,
      pendingWidth: null,
    };
    setResizing(true);
    document.body.style.userSelect = "none";
    document.body.style.cursor = "col-resize";
    document.addEventListener("pointermove", onMove);
    document.addEventListener("pointerup", onStop, { once: true });
    window.addEventListener("blur", onStop, { once: true });
  };

  useEffect(() => {
    const handleViewportResize = () => setDetailWidth((current) => clampDetailWidth(current));
    window.addEventListener("resize", handleViewportResize);
    return () => {
      window.removeEventListener("resize", handleViewportResize);
      stopResizing();
    };
  }, []);

  const detailStyle = { "--detail-panel-width": `${detailWidth}px` } as CSSProperties;
  const detailWidthMax = detailWidthLimit();

  const updateWidthByKeyboard = (nextWidth: number) => {
    const clamped = clampDetailWidth(nextWidth);
    widthRef.current = clamped;
    setDetailWidth(clamped);
    persistDetailWidth(clamped);
  };

  const handleResizeKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      updateWidthByKeyboard(widthRef.current + DETAIL_WIDTH_KEYBOARD_STEP);
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      updateWidthByKeyboard(widthRef.current - DETAIL_WIDTH_KEYBOARD_STEP);
    } else if (event.key === "Home") {
      event.preventDefault();
      updateWidthByKeyboard(MIN_DETAIL_WIDTH);
    } else if (event.key === "End") {
      event.preventDefault();
      updateWidthByKeyboard(detailWidthMax);
    }
  };

  if (docked) {
    return (
      <aside className="detail is-docked" ref={detailRef}>
        {children}
      </aside>
    );
  }

  return (
    <div className={`detail-backdrop ${backdropClassName} ${resizing ? "is-resizing" : ""}`.trim()} onClick={onClose}>
      <aside className="detail" ref={detailRef} style={detailStyle} onClick={(event) => event.stopPropagation()}>
        <div
          className="detail-resize-handle"
          role="separator"
          aria-orientation="vertical"
          aria-label={localize(language, "Resize conversation details panel", "调整对话详情面板宽度")}
          aria-valuemin={MIN_DETAIL_WIDTH}
          aria-valuemax={detailWidthMax}
          aria-valuenow={Math.round(detailWidth)}
          tabIndex={0}
          onPointerDown={startResizing}
          onKeyDown={handleResizeKeyDown}
        />
        {children}
      </aside>
    </div>
  );
}
