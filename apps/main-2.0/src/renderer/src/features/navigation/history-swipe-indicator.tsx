import { forwardRef } from "react";
import { ArrowLeft, ArrowRight } from "lucide-react";

const RING_RADIUS = 17;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

/**
 * Edge indicator for horizontal trackpad history swipes.
 * Driven solely via `data-*` attributes and CSS custom properties from
 * `useHorizontalHistorySwipe` so 120Hz wheel gestures never trigger React re-renders.
 */
export const HistorySwipeIndicator = forwardRef<HTMLDivElement>(
  function HistorySwipeIndicator(_props, ref) {
    return (
      <div
        ref={ref}
        className="history-swipe-layer"
        aria-hidden="true"
        data-state="idle"
        data-direction="back"
        data-available="true"
      >
        <div className="history-swipe-pill">
          <svg className="history-swipe-ring" viewBox="0 0 38 38" width="38" height="38">
            <circle className="history-swipe-ring-track" cx="19" cy="19" r={RING_RADIUS} />
            <circle
              className="history-swipe-ring-progress"
              cx="19"
              cy="19"
              r={RING_RADIUS}
              strokeDasharray={RING_CIRCUMFERENCE}
            />
          </svg>
          <span className="history-swipe-icon history-swipe-icon-back">
            <ArrowLeft size={16} strokeWidth={2.25} />
          </span>
          <span className="history-swipe-icon history-swipe-icon-forward">
            <ArrowRight size={16} strokeWidth={2.25} />
          </span>
        </div>
      </div>
    );
  },
);
