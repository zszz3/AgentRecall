import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { CSSProperties } from "react";

export interface ContextMenuPoint {
  x: number;
  y: number;
}

const VIEWPORT_PADDING = 8;

export function clampedContextMenuPosition(
  point: ContextMenuPoint,
  menuSize: { width: number; height: number },
  viewportSize: { width: number; height: number },
): ContextMenuPoint {
  return {
    x: clamp(point.x, VIEWPORT_PADDING, Math.max(VIEWPORT_PADDING, viewportSize.width - menuSize.width - VIEWPORT_PADDING)),
    y: clamp(point.y, VIEWPORT_PADDING, Math.max(VIEWPORT_PADDING, viewportSize.height - menuSize.height - VIEWPORT_PADDING)),
  };
}

/**
 * Keeps an open context menu inside the window and closes it once the user moves on: pressing
 * anywhere outside it, scrolling its target away, resizing or leaving the window, or Escape.
 */
export function useContextMenu(point: ContextMenuPoint, onClose: () => void): {
  ref: React.RefObject<HTMLDivElement | null>;
  style: CSSProperties;
} {
  const ref = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<ContextMenuPoint>(point);

  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) {
      setPosition(point);
      return;
    }
    const rect = element.getBoundingClientRect();
    setPosition(
      clampedContextMenuPosition(
        point,
        { width: rect.width, height: rect.height },
        { width: window.innerWidth, height: window.innerHeight },
      ),
    );
  }, [point]);

  useEffect(() => {
    const closeFromOutside = (event: Event): void => {
      if (!(event.target instanceof Node && ref.current?.contains(event.target))) onClose();
    };
    const closeOnEscape = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      onClose();
    };
    window.addEventListener("pointerdown", closeFromOutside, true);
    window.addEventListener("scroll", closeFromOutside, true);
    window.addEventListener("resize", onClose);
    window.addEventListener("blur", onClose);
    window.addEventListener("keydown", closeOnEscape, true);
    return () => {
      window.removeEventListener("pointerdown", closeFromOutside, true);
      window.removeEventListener("scroll", closeFromOutside, true);
      window.removeEventListener("resize", onClose);
      window.removeEventListener("blur", onClose);
      window.removeEventListener("keydown", closeOnEscape, true);
    };
  }, [onClose]);

  return {
    ref,
    style: { left: position.x, top: position.y },
  };
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}
