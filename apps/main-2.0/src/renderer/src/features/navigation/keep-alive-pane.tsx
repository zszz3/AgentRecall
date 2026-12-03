import { memo, Suspense, type ReactElement, type ReactNode } from "react";

// Keeps visited pages mounted for instant tab switching while preventing hidden pages
// from re-rendering whenever the active page triggers state updates in App.
export const KeepAlivePane = memo(
  function KeepAlivePane({ active, fallback, children }: { active: boolean; fallback?: ReactNode; children: ReactNode }): ReactElement {
    return (
      <div className="app-page-slot" hidden={!active}>
        {fallback ? <Suspense fallback={fallback}>{children}</Suspense> : children}
      </div>
    );
  },
  (prev, next) => !prev.active && !next.active,
);
