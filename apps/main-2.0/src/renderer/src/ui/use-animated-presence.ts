import { useEffect, useRef, useState } from "react";

export type AnimatedPresenceState = "entering" | "entered" | "exiting";

function prefersReducedMotion(): boolean {
  return typeof window !== "undefined"
    && (window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches ?? false);
}

/**
 * Keeps an element mounted for a short exit animation before unmounting.
 * Immediately unmounts under `prefers-reduced-motion: reduce` and cancels pending exit
 * timers if re-opened mid-exit or when the owner component unmounts.
 */
export function useAnimatedPresence(
  open: boolean,
  exitMs = 130,
): { mounted: boolean; state: AnimatedPresenceState } {
  const [mounted, setMounted] = useState(open);
  const [state, setState] = useState<AnimatedPresenceState>(open ? "entered" : "exiting");
  const timerRef = useRef<number | null>(null);
  const frameRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      if (frameRef.current !== null) {
        window.cancelAnimationFrame(frameRef.current);
        frameRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    if (frameRef.current !== null) {
      window.cancelAnimationFrame(frameRef.current);
      frameRef.current = null;
    }

    if (open) {
      if (prefersReducedMotion()) {
        setMounted(true);
        setState("entered");
        return;
      }
      if (!mounted) {
        setMounted(true);
        setState("entering");
        frameRef.current = window.requestAnimationFrame(() => {
          frameRef.current = null;
          setState("entered");
        });
      } else {
        setState("entered");
      }
      return;
    }

    if (!mounted) return;
    if (prefersReducedMotion() || exitMs <= 0) {
      setMounted(false);
      setState("exiting");
      return;
    }

    setState("exiting");
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      setMounted(false);
    }, exitMs);
  }, [open, exitMs]);

  return { mounted, state };
}
