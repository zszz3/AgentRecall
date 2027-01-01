import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";

const EXPAND_SETTLE_MS = 260;
const COLLAPSE_EXIT_MS = 220;

function prefersReducedMotion(): boolean {
  return typeof window !== "undefined"
    && (window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches ?? false);
}

/**
 * Controlled bidirectional height + opacity disclosure wrapper (`grid-template-rows: 0fr <-> 1fr`).
 *
 * Drives `data-open`, `data-animating`, and `data-settled` directly on the DOM node inside
 * `useLayoutEffect` + nested `requestAnimationFrame` so toggling never causes a second React
 * re-render of heavy subtrees or synchronous forced reflows.
 */
export function Collapsible({
  open,
  animate = true,
  unmountOnExit = true,
  className,
  innerClassName,
  id,
  children,
}: {
  open: boolean;
  animate?: boolean;
  unmountOnExit?: boolean;
  className?: string;
  innerClassName?: string;
  id?: string;
  children: ReactNode;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const frameARef = useRef<number | null>(null);
  const frameBRef = useRef<number | null>(null);
  const timerRef = useRef<number | null>(null);
  const initialMountRef = useRef(true);
  const prevOpenRef = useRef(open);
  const shouldAnimate = animate && !prefersReducedMotion();

  const [mounted, setMounted] = useState(open || !unmountOnExit);
  const isRendered = open || mounted || !unmountOnExit;

  const clearScheduled = () => {
    if (frameARef.current !== null) {
      window.cancelAnimationFrame(frameARef.current);
      frameARef.current = null;
    }
    if (frameBRef.current !== null) {
      window.cancelAnimationFrame(frameBRef.current);
      frameBRef.current = null;
    }
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  };

  useEffect(() => () => clearScheduled(), []);

  useLayoutEffect(() => {
    clearScheduled();
    const el = rootRef.current;

    if (initialMountRef.current) {
      initialMountRef.current = false;
      prevOpenRef.current = open;
      if (el) {
        el.dataset.animate = shouldAnimate ? "true" : "false";
        el.dataset.open = open ? "true" : "false";
        if (open) el.dataset.settled = "true";
        else delete el.dataset.settled;
        delete el.dataset.animating;
      }
      return;
    }

    const wasOpen = prevOpenRef.current;
    prevOpenRef.current = open;

    if (!shouldAnimate) {
      setMounted(open || !unmountOnExit);
      if (el) {
        el.dataset.animate = "false";
        el.dataset.open = open ? "true" : "false";
        if (open) el.dataset.settled = "true";
        else delete el.dataset.settled;
        delete el.dataset.animating;
      }
      return;
    }

    if (open) {
      if (!mounted) setMounted(true);
      if (!el) return;
      el.dataset.animate = "true";

      if (!wasOpen) {
        const isAlreadyMidOpen = el.dataset.animating === "true";
        if (!isAlreadyMidOpen) {
          el.dataset.open = "false";
          delete el.dataset.settled;
          el.dataset.animating = "true";
        }
        frameARef.current = window.requestAnimationFrame(() => {
          frameARef.current = null;
          frameBRef.current = window.requestAnimationFrame(() => {
            frameBRef.current = null;
            const node = rootRef.current;
            if (!node) return;
            node.dataset.open = "true";
            timerRef.current = window.setTimeout(() => {
              timerRef.current = null;
              if (!rootRef.current) return;
              delete rootRef.current.dataset.animating;
              rootRef.current.dataset.settled = "true";
            }, EXPAND_SETTLE_MS);
          });
        });
      }
      return;
    }

    // Closing: clear `data-settled` immediately so overflow clips cleanly during collapse.
    if (!el) {
      if (unmountOnExit) setMounted(false);
      return;
    }
    el.dataset.animate = "true";
    delete el.dataset.settled;
    el.dataset.animating = "true";
    el.dataset.open = "false";

    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      if (rootRef.current) delete rootRef.current.dataset.animating;
      if (unmountOnExit) setMounted(false);
    }, COLLAPSE_EXIT_MS);
  }, [open, shouldAnimate, unmountOnExit]);

  const handleTransitionEnd = (event: React.TransitionEvent<HTMLDivElement>) => {
    const el = rootRef.current;
    if (!el || event.target !== el || event.propertyName !== "grid-template-rows") return;
    clearScheduled();
    delete el.dataset.animating;
    if (prevOpenRef.current) {
      el.dataset.settled = "true";
    } else if (unmountOnExit) {
      setMounted(false);
    }
  };

  if (!isRendered) return null;

  return (
    <div
      ref={rootRef}
      id={id}
      className={className ? `ui-collapsible ${className}` : "ui-collapsible"}
      data-open={open ? "true" : "false"}
      data-animate={shouldAnimate ? "true" : "false"}
      onTransitionEnd={handleTransitionEnd}
    >
      <div className={innerClassName ? `ui-collapsible-inner ${innerClassName}` : "ui-collapsible-inner"}>
        {children}
      </div>
    </div>
  );
}
