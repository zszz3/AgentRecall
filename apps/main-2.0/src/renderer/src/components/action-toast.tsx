import type { ReactElement } from "react";
import { X } from "lucide-react";
import type { ActionStatus } from "../app-types";
import { localize, readInitialLanguage, type LanguageMode } from "../language";

export function ActionToast({
  status,
  language,
  onClose,
}: {
  status: ActionStatus | { kind: "info"; message: string };
  language?: LanguageMode;
  onClose(): void;
}): ReactElement {
  const resolvedLanguage = language ?? readInitialLanguage();
  const isError = status.kind === "error";
  const showClose = isError || status.kind === "info" || status.kind === "success";
  return (
    <div
      className={`action-toast ${status.kind}`}
      role={isError ? "alert" : "status"}
      aria-live={isError ? "assertive" : "polite"}
    >
      <span>{status.message}</span>
      {showClose ? (
        <button
          type="button"
          className="action-toast-close"
          onClick={onClose}
          aria-label={localize(resolvedLanguage, "Close", "关闭")}
        >
          <X size={14} />
        </button>
      ) : null}
    </div>
  );
}
