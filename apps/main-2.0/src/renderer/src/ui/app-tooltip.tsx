import { useEffect, useLayoutEffect, useRef, useState, type ReactElement } from "react";
import { createPortal } from "react-dom";

const OPEN_DELAY_MS = 280;
const WARM_DELAY_MS = 60;
const WARM_WINDOW_MS = 450;
const FOCUS_DELAY_MS = 180;
const VIEWPORT_MARGIN = 8;
const OFFSET = 8;

type Placement = "top" | "bottom" | "left" | "right";

interface ActiveTooltip {
  target: HTMLElement;
  text: string;
}

function shouldSuppressTooltip(el: HTMLElement, text: string): boolean {
  if (!text.trim()) return true;
  if (el.closest("[data-native-tooltip]") || el.closest('[role="tooltip"]')) return true;
  const expandedRailItem = el.closest('.nav-rail[data-expanded="true"] .nav-rail-item');
  if (expandedRailItem && el === expandedRailItem) {
    const labelText = el.querySelector(".nav-rail-label")?.textContent?.trim();
    if (labelText && labelText === text.trim()) return true;
  }
  return false;
}

function computeTooltipPosition(
  targetRect: DOMRect,
  tipWidth: number,
  tipHeight: number,
  preferRight: boolean,
): { left: number; top: number; placement: Placement } {
  const vw = window.innerWidth;
  const vh = window.innerHeight;

  const clampX = (x: number) => Math.max(VIEWPORT_MARGIN, Math.min(vw - tipWidth - VIEWPORT_MARGIN, x));
  const clampY = (y: number) => Math.max(VIEWPORT_MARGIN, Math.min(vh - tipHeight - VIEWPORT_MARGIN, y));

  if (preferRight) {
    const rightLeft = targetRect.right + OFFSET;
    if (rightLeft + tipWidth <= vw - VIEWPORT_MARGIN) {
      return {
        left: rightLeft,
        top: clampY(targetRect.top + (targetRect.height - tipHeight) / 2),
        placement: "right",
      };
    }
    const leftLeft = targetRect.left - tipWidth - OFFSET;
    if (leftLeft >= VIEWPORT_MARGIN) {
      return {
        left: leftLeft,
        top: clampY(targetRect.top + (targetRect.height - tipHeight) / 2),
        placement: "left",
      };
    }
  }

  const centerX = targetRect.left + (targetRect.width - tipWidth) / 2;
  // Keep tooltips below the 36px macOS titlebar strip + 8px margin so page-header controls flip downward cleanly.
  if (targetRect.top < 52 || targetRect.top - tipHeight - OFFSET < 44) {
    return {
      left: clampX(centerX),
      top: clampY(targetRect.bottom + OFFSET),
      placement: "bottom",
    };
  }
  return {
    left: clampX(centerX),
    top: clampY(targetRect.top - tipHeight - OFFSET),
    placement: "top",
  };
}

/**
 * Global DOM tooltip controller replacing flaky, slow native macOS `title` tooltips
 * (especially inside/near `-webkit-app-region: drag` areas such as the navigation rail
 * and page headers).
 */
export function AppTooltip(): ReactElement | null {
  const [tooltip, setTooltip] = useState<ActiveTooltip | null>(null);
  const [position, setPosition] = useState<{ left: number; top: number; placement: Placement }>({
    left: -9999,
    top: -9999,
    placement: "top",
  });
  const tipRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    let activeEl: HTMLElement | null = null;
    let stashedTitle: string | null = null;
    let openTimer: number | null = null;
    let isShowing = false;
    let lastHideAt = 0;
    let observer: MutationObserver | null = null;

    const clearOpenTimer = () => {
      if (openTimer !== null) {
        window.clearTimeout(openTimer);
        openTimer = null;
      }
    };

    const disconnectObserver = () => {
      observer?.disconnect();
      observer = null;
    };

    const restoreStashedTitle = (el: HTMLElement | null, value: string | null) => {
      if (!el || value === null) return;
      if (el.isConnected && !el.hasAttribute("title")) {
        el.setAttribute("title", value);
      }
    };

    const clearActive = (wasVisible: boolean) => {
      clearOpenTimer();
      disconnectObserver();
      const prevEl = activeEl;
      const prevTitle = stashedTitle;
      activeEl = null;
      stashedTitle = null;
      restoreStashedTitle(prevEl, prevTitle);
      if (wasVisible || isShowing) {
        isShowing = false;
        lastHideAt = Date.now();
        setTooltip(null);
      }
    };

    const hide = () => {
      clearActive(isShowing);
    };

    const findTooltipTarget = (raw: EventTarget | null): HTMLElement | null => {
      const startEl = raw instanceof Element ? raw : raw instanceof Node ? raw.parentElement : null;
      if (!startEl) return null;
      const closestTitled = startEl.closest("[title]");
      if (activeEl && raw instanceof Node && activeEl.contains(raw)) {
        if (closestTitled && closestTitled !== activeEl && activeEl.contains(closestTitled) && closestTitled instanceof HTMLElement) {
          return closestTitled;
        }
        return activeEl;
      }
      return closestTitled instanceof HTMLElement ? closestTitled : null;
    };

    const showFor = (el: HTMLElement, delayMs: number) => {
      if (el === activeEl) return;

      const hadVisible = isShowing;
      clearActive(false);

      const rawTitle = el.getAttribute("title");
      if (!rawTitle || shouldSuppressTooltip(el, rawTitle)) {
        if (hadVisible) {
          isShowing = false;
          lastHideAt = Date.now();
          setTooltip(null);
        }
        return;
      }

      activeEl = el;
      stashedTitle = rawTitle;
      el.removeAttribute("title");

      observer = new MutationObserver(() => {
        if (activeEl !== el) return;
        // Our own stash calls removeAttribute("title"), so only react when external code writes a new attribute.
        if (!el.hasAttribute("title")) return;
        const nextTitle = el.getAttribute("title");
        if (!nextTitle || shouldSuppressTooltip(el, nextTitle)) {
          stashedTitle = nextTitle;
          clearActive(isShowing);
          return;
        }
        stashedTitle = nextTitle;
        el.removeAttribute("title");
        if (isShowing) {
          setTooltip({ target: el, text: nextTitle });
        }
      });
      observer.observe(el, { attributes: true, attributeFilter: ["title"] });

      if (hadVisible) {
        isShowing = false;
        lastHideAt = Date.now();
        setTooltip(null);
      }

      openTimer = window.setTimeout(() => {
        openTimer = null;
        if (activeEl !== el || !el.isConnected || stashedTitle === null) {
          clearActive(isShowing);
          return;
        }
        if (shouldSuppressTooltip(el, stashedTitle)) {
          clearActive(isShowing);
          return;
        }
        isShowing = true;
        setTooltip({ target: el, text: stashedTitle });
      }, delayMs);
    };

    const onPointerOver = (event: PointerEvent) => {
      if (event.pointerType === "touch") return;
      const target = findTooltipTarget(event.target);
      if (!target) {
        if (activeEl) hide();
        return;
      }
      if (target === activeEl) return;
      const isWarm = isShowing || (lastHideAt > 0 && Date.now() - lastHideAt <= WARM_WINDOW_MS);
      showFor(target, isWarm ? WARM_DELAY_MS : OPEN_DELAY_MS);
    };

    const onPointerOut = (event: PointerEvent) => {
      if (!activeEl) return;
      const related = event.relatedTarget;
      if (related instanceof Node && activeEl.contains(related)) return;
      hide();
    };

    const onFocusIn = (event: FocusEvent) => {
      const target = findTooltipTarget(event.target);
      if (!target) return;
      let focusVisible = false;
      try {
        focusVisible = target.matches(":focus-visible");
      } catch {
        focusVisible = false;
      }
      if (!focusVisible) return;
      showFor(target, FOCUS_DELAY_MS);
    };

    const onFocusOut = (event: FocusEvent) => {
      if (!activeEl) return;
      const related = event.relatedTarget;
      if (related instanceof Node && activeEl.contains(related)) return;
      hide();
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" || event.key === "Enter" || event.key === " ") {
        hide();
      }
    };

    document.addEventListener("pointerover", onPointerOver, true);
    document.addEventListener("pointerout", onPointerOut, true);
    document.addEventListener("focusin", onFocusIn, true);
    document.addEventListener("focusout", onFocusOut, true);
    document.addEventListener("pointerdown", hide, true);
    document.addEventListener("click", hide, true);
    document.addEventListener("wheel", hide, { capture: true, passive: true });
    document.addEventListener("scroll", hide, { capture: true, passive: true });
    document.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("mouseleave", hide);
    window.addEventListener("blur", hide);

    return () => {
      document.removeEventListener("pointerover", onPointerOver, true);
      document.removeEventListener("pointerout", onPointerOut, true);
      document.removeEventListener("focusin", onFocusIn, true);
      document.removeEventListener("focusout", onFocusOut, true);
      document.removeEventListener("pointerdown", hide, true);
      document.removeEventListener("click", hide, true);
      document.removeEventListener("wheel", hide, true);
      document.removeEventListener("scroll", hide, true);
      document.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("mouseleave", hide);
      window.removeEventListener("blur", hide);
      clearActive(false);
    };
  }, []);

  useLayoutEffect(() => {
    if (!tooltip) return;
    const node = tipRef.current;
    if (!node || !tooltip.target.isConnected) return;
    const rect = tooltip.target.getBoundingClientRect();
    const preferRight = Boolean(tooltip.target.closest('[data-tooltip-placement="right"]'));
    setPosition(computeTooltipPosition(rect, node.offsetWidth, node.offsetHeight, preferRight));
  }, [tooltip]);

  if (!tooltip) return null;

  return createPortal(
    <div
      ref={tipRef}
      className="ui-tooltip"
      role="tooltip"
      data-placement={position.placement}
      style={{ left: `${position.left}px`, top: `${position.top}px` }}
    >
      {tooltip.text}
    </div>,
    document.body,
  );
}
