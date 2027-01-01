import { useEffect, useRef, type RefObject } from "react";

const SWIPE_THRESHOLD_PX = 110;
const SWIPE_MAX_SUM_PX = 148;
const SWIPE_DEADZONE_PX = 14;
const REVERSAL_CANCEL_PX = 24;
const GESTURE_RELEASE_MS = 145;
const ORPHAN_CANCEL_MS = 500;
const TAIL_MIN_DELTA_PX = 1.5;
const TRIGGER_COOLDOWN_MS = 260;
const CANCEL_HIDE_MS = 200;
const TRIGGER_HIDE_MS = 240;
const ARRIVAL_MOTION_MS = 200;

/**
 * Returns true when any scrollable ancestor under `target` can still pan horizontally
 * in the direction of `deltaX`, preventing accidental back/forward swipes while panning
 * wide heatmaps, context timelines, code blocks, or tables.
 */
export function hasHorizontalScrollableAncestor(target: EventTarget | null, deltaX: number): boolean {
  if (!(target instanceof Element) || deltaX === 0) return false;
  let node: Element | null = target;
  while (node && node !== document.body && node !== document.documentElement) {
    if (node instanceof HTMLElement) {
      if (node.dataset.noHistorySwipe === "true") return true;
      if (node.scrollWidth > node.clientWidth + 2) {
        const overflowX = window.getComputedStyle(node).overflowX;
        if (overflowX === "auto" || overflowX === "scroll") {
          const canScrollLeft = node.scrollLeft > 0;
          const canScrollRight = node.scrollLeft + node.clientWidth < node.scrollWidth - 1;
          if ((deltaX < 0 && canScrollLeft) || (deltaX > 0 && canScrollRight)) {
            return true;
          }
        }
      }
    }
    node = node.parentElement;
  }
  return false;
}

function hasOpenModalDialog(): boolean {
  const dialogs = document.querySelectorAll<HTMLElement>(
    '[role="dialog"], dialog[open], .dialog-backdrop, .detail-backdrop',
  );
  for (const dialog of dialogs) {
    if (dialog.closest(".detail-inline")) continue;
    return true;
  }
  return false;
}

/**
 * Enables two-finger horizontal trackpad swipes (and mouse side buttons 3/4) for
 * navigation history while guarding nested horizontal scrollers and momentum tails.
 */
export function useHorizontalHistorySwipe({
  canGoBack,
  canGoForward,
  onGoBack,
  onGoForward,
  disabled = false,
  indicatorRef,
  workspaceRef,
}: {
  canGoBack: boolean;
  canGoForward: boolean;
  onGoBack(): void;
  onGoForward(): void;
  disabled?: boolean;
  indicatorRef?: RefObject<HTMLDivElement | null>;
  workspaceRef?: RefObject<HTMLElement | null>;
}): void {
  const handlersRef = useRef({ canGoBack, canGoForward, onGoBack, onGoForward });
  handlersRef.current = { canGoBack, canGoForward, onGoBack, onGoForward };
  const indicatorRefHolder = useRef(indicatorRef);
  indicatorRefHolder.current = indicatorRef;
  const workspaceRefHolder = useRef(workspaceRef);
  workspaceRefHolder.current = workspaceRef;

  useEffect(() => {
    const subscribeScrollGesture = window.sessionSearch?.onScrollGesture;
    const hasNativeGestureBridge = typeof subscribeScrollGesture === "function";

    let sumX = 0;
    let blockedByInnerScroll = false;
    let lockedAfterTrigger = false;
    let nativeGestureActive = false;
    let armedDirection: "back" | "forward" | null = null;
    let oppositeAccum = 0;
    let resetTimer: number | null = null;
    let orphanCancelTimer: number | null = null;
    let cooldownTimer: number | null = null;
    let hideVisualTimer: number | null = null;
    let arrivalTimer: number | null = null;
    let arrivalFrame: number | null = null;

    const getIndicator = () => indicatorRefHolder.current?.current ?? null;
    const getWorkspace = () => workspaceRefHolder.current?.current ?? null;

    const clearResetTimer = () => {
      if (resetTimer !== null) {
        window.clearTimeout(resetTimer);
        resetTimer = null;
      }
    };

    const clearOrphanCancelTimer = () => {
      if (orphanCancelTimer !== null) {
        window.clearTimeout(orphanCancelTimer);
        orphanCancelTimer = null;
      }
    };

    const clearCooldownTimer = () => {
      if (cooldownTimer !== null) {
        window.clearTimeout(cooldownTimer);
        cooldownTimer = null;
      }
    };

    const clearHideVisualTimer = () => {
      if (hideVisualTimer !== null) {
        window.clearTimeout(hideVisualTimer);
        hideVisualTimer = null;
      }
    };

    const clearArrival = () => {
      if (arrivalFrame !== null) {
        window.cancelAnimationFrame(arrivalFrame);
        arrivalFrame = null;
      }
      if (arrivalTimer !== null) {
        window.clearTimeout(arrivalTimer);
        arrivalTimer = null;
      }
      const ws = getWorkspace();
      if (ws) delete ws.dataset.swipeArrival;
    };

    const resetIndicatorImmediate = () => {
      clearHideVisualTimer();
      clearArrival();
      const el = getIndicator();
      if (!el) return;
      el.dataset.state = "idle";
      delete el.dataset.armed;
      el.style.setProperty("--swipe-progress", "0");
      el.style.setProperty("--swipe-offset", "0px");
      el.style.setProperty("--swipe-opacity", "0");
      el.style.setProperty("--swipe-scale", "0.85");
    };

    if (disabled) {
      resetIndicatorImmediate();
      return;
    }

    const cancelVisual = () => {
      const el = getIndicator();
      if (!el || el.dataset.state !== "tracking") return;
      clearHideVisualTimer();
      el.dataset.state = "cancelling";
      delete el.dataset.armed;
      el.style.setProperty("--swipe-progress", "0");
      el.style.setProperty("--swipe-offset", "0px");
      el.style.setProperty("--swipe-opacity", "0");
      el.style.setProperty("--swipe-scale", "0.82");
      hideVisualTimer = window.setTimeout(() => {
        hideVisualTimer = null;
        const node = getIndicator();
        if (node && node.dataset.state === "cancelling") {
          node.dataset.state = "idle";
        }
      }, CANCEL_HIDE_MS);
    };

    const updateTracking = (
      nextSumX: number,
      backAvailable: boolean,
      forwardAvailable: boolean,
      armed: boolean,
    ) => {
      const el = getIndicator();
      if (!el) return;
      const absX = Math.abs(nextSumX);
      if (absX < SWIPE_DEADZONE_PX) {
        if (el.dataset.state === "tracking") cancelVisual();
        return;
      }
      clearHideVisualTimer();
      const direction: "back" | "forward" = nextSumX < 0 ? "back" : "forward";
      const available = direction === "back" ? backAvailable : forwardAvailable;
      const raw = absX - SWIPE_DEADZONE_PX;

      let progress = 0;
      let offsetPx = 0;
      let opacity = 0;
      let scale = 0.85;

      if (available) {
        progress = Math.min(1, raw / (SWIPE_THRESHOLD_PX - SWIPE_DEADZONE_PX));
        const eased = 1 - (1 - progress) * (1 - progress);
        offsetPx = eased * 58;
        opacity = Math.min(1, 0.25 + eased * 0.75);
        scale = 0.86 + eased * 0.14;
      } else {
        const damped = 1 - Math.exp(-raw / 110);
        progress = 0;
        offsetPx = damped * 46;
        opacity = damped * 0.48;
        scale = 0.84 + damped * 0.04;
      }

      el.dataset.state = "tracking";
      el.dataset.direction = direction;
      el.dataset.available = available ? "true" : "false";
      if (armed && available) el.dataset.armed = "true";
      else delete el.dataset.armed;
      el.style.setProperty("--swipe-progress", progress.toFixed(3));
      el.style.setProperty("--swipe-offset", `${offsetPx.toFixed(2)}px`);
      el.style.setProperty("--swipe-opacity", opacity.toFixed(3));
      el.style.setProperty("--swipe-scale", scale.toFixed(3));
    };

    const triggerVisual = (direction: "back" | "forward") => {
      const el = getIndicator();
      if (el) {
        clearHideVisualTimer();
        el.dataset.direction = direction;
        el.dataset.available = "true";
        el.dataset.state = "triggered";
        delete el.dataset.armed;
        el.style.setProperty("--swipe-progress", "1");
        el.style.setProperty("--swipe-offset", "58px");
        el.style.setProperty("--swipe-opacity", "1");
        el.style.setProperty("--swipe-scale", "1");
        hideVisualTimer = window.setTimeout(() => {
          hideVisualTimer = null;
          const node = getIndicator();
          if (node && node.dataset.state === "triggered") {
            node.dataset.state = "idle";
            node.style.setProperty("--swipe-progress", "0");
            node.style.setProperty("--swipe-offset", "0px");
            node.style.setProperty("--swipe-opacity", "0");
            node.style.setProperty("--swipe-scale", "0.85");
          }
        }, TRIGGER_HIDE_MS);
      }

      const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches ?? false;
      const ws = getWorkspace();
      if (ws && !reduced) {
        clearArrival();
        arrivalFrame = window.requestAnimationFrame(() => {
          arrivalFrame = null;
          const node = getWorkspace();
          if (!node) return;
          node.dataset.swipeArrival = direction;
          arrivalTimer = window.setTimeout(() => {
            arrivalTimer = null;
            const target = getWorkspace();
            if (target) delete target.dataset.swipeArrival;
          }, ARRIVAL_MOTION_MS);
        });
      }
    };

    const resetGestureState = () => {
      sumX = 0;
      blockedByInnerScroll = false;
      armedDirection = null;
      oppositeAccum = 0;
    };

    const lockUntilSilence = () => {
      lockedAfterTrigger = true;
      armedDirection = null;
      oppositeAccum = 0;
      clearCooldownTimer();
      cooldownTimer = window.setTimeout(() => {
        lockedAfterTrigger = false;
        resetGestureState();
        cooldownTimer = null;
      }, TRIGGER_COOLDOWN_MS);
    };

    const commitOrCancelRelease = () => {
      clearResetTimer();
      clearOrphanCancelTimer();
      const pendingDirection = armedDirection;
      resetGestureState();

      const current = handlersRef.current;
      if (pendingDirection === "back" && current.canGoBack) {
        current.onGoBack();
        triggerVisual("back");
        lockUntilSilence();
      } else if (pendingDirection === "forward" && current.canGoForward) {
        current.onGoForward();
        triggerVisual("forward");
        lockUntilSilence();
      } else {
        cancelVisual();
      }
    };

    const abortGesture = () => {
      nativeGestureActive = false;
      clearResetTimer();
      clearOrphanCancelTimer();
      resetGestureState();
      cancelVisual();
    };

    const scheduleGestureRelease = () => {
      clearResetTimer();
      resetTimer = window.setTimeout(() => {
        commitOrCancelRelease();
      }, GESTURE_RELEASE_MS);
    };

    const offScrollGesture = hasNativeGestureBridge
      ? subscribeScrollGesture((phase) => {
          if (phase === "begin") {
            nativeGestureActive = true;
            clearResetTimer();
            clearOrphanCancelTimer();
            // A fresh physical gesture begins; unlock immediately so back-to-back swipes respond
            // without waiting out cooldown. Keep sumX when already unlocked because Chromium's
            // first mouseWheel event can arrive a few milliseconds before gestureScrollBegin.
            if (lockedAfterTrigger) {
              clearCooldownTimer();
              lockedAfterTrigger = false;
              resetGestureState();
            }
          } else if (phase === "end") {
            nativeGestureActive = false;
            commitOrCancelRelease();
          } else if (phase === "cancel") {
            abortGesture();
          }
        })
      : undefined;

    const onWheel = (event: WheelEvent) => {
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      if (hasOpenModalDialog()) return;
      const { deltaX, deltaY } = event;
      if (Math.abs(deltaX) < 1) return;

      if (lockedAfterTrigger) {
        lockUntilSilence();
        return;
      }

      if (hasHorizontalScrollableAncestor(event.target, deltaX)) {
        blockedByInnerScroll = true;
        armedDirection = null;
        oppositeAccum = 0;
        sumX = 0;
        cancelVisual();
      }

      if (hasNativeGestureBridge) {
        // Never auto-commit navigation on wheel inactivity; only cancel stray visuals if a wheel
        // arrived without gestureScrollBegin ever firing.
        if (!nativeGestureActive) {
          clearOrphanCancelTimer();
          orphanCancelTimer = window.setTimeout(() => {
            orphanCancelTimer = null;
            if (!nativeGestureActive) abortGesture();
          }, ORPHAN_CANCEL_MS);
        }
      } else if (Math.abs(deltaX) >= TAIL_MIN_DELTA_PX || resetTimer === null) {
        scheduleGestureRelease();
      }

      if (blockedByInnerScroll) return;
      if (Math.abs(deltaX) <= Math.abs(deltaY) * 1.8) return;

      const current = handlersRef.current;
      sumX = Math.max(-SWIPE_MAX_SUM_PX, Math.min(SWIPE_MAX_SUM_PX, sumX + deltaX));

      if (armedDirection !== null) {
        const isOpposite = (armedDirection === "back" && deltaX > 0)
          || (armedDirection === "forward" && deltaX < 0);
        if (isOpposite) {
          oppositeAccum += Math.abs(deltaX);
          if (oppositeAccum >= REVERSAL_CANCEL_PX) {
            armedDirection = null;
            sumX = Math.sign(sumX) * Math.min(Math.abs(sumX), SWIPE_THRESHOLD_PX - 20);
          }
        } else {
          oppositeAccum = 0;
        }
      }

      if (sumX <= -SWIPE_THRESHOLD_PX && current.canGoBack && oppositeAccum < REVERSAL_CANCEL_PX) {
        armedDirection = "back";
      } else if (sumX >= SWIPE_THRESHOLD_PX && current.canGoForward && oppositeAccum < REVERSAL_CANCEL_PX) {
        armedDirection = "forward";
      } else if (Math.abs(sumX) < SWIPE_THRESHOLD_PX) {
        armedDirection = null;
      }

      updateTracking(sumX, current.canGoBack, current.canGoForward, armedDirection !== null);
    };

    const onMouseUp = (event: MouseEvent) => {
      if (hasOpenModalDialog()) return;
      const current = handlersRef.current;
      if (event.button === 3 && current.canGoBack) {
        event.preventDefault();
        current.onGoBack();
        triggerVisual("back");
      } else if (event.button === 4 && current.canGoForward) {
        event.preventDefault();
        current.onGoForward();
        triggerVisual("forward");
      }
    };

    const onVisibilityChange = () => {
      if (document.hidden) abortGesture();
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") abortGesture();
    };

    window.addEventListener("wheel", onWheel, { passive: true });
    window.addEventListener("mouseup", onMouseUp);
    window.addEventListener("blur", abortGesture);
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("pointerdown", abortGesture);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      offScrollGesture?.();
      window.removeEventListener("wheel", onWheel);
      window.removeEventListener("mouseup", onMouseUp);
      window.removeEventListener("blur", abortGesture);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("pointerdown", abortGesture);
      window.removeEventListener("keydown", onKeyDown);
      clearResetTimer();
      clearOrphanCancelTimer();
      clearCooldownTimer();
      resetIndicatorImmediate();
    };
  }, [disabled]);
}
