import type { ReactNode } from "react";

export function WorkbenchSection({
  title,
  description,
  action,
  children,
}: {
  title: string;
  description?: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="workbench-section">
      <div className="workbench-section-heading">
        <div>
          <h4>{title}</h4>
          {description ? <p>{description}</p> : null}
        </div>
        {action}
      </div>
      {children}
    </section>
  );
}

export function InlineStatus({
  tone,
  children,
}: {
  tone: "success" | "danger" | "muted" | "busy";
  children: ReactNode;
}) {
  return (
    <span className={`workbench-inline-status is-${tone}`}>
      <i />
      {children}
    </span>
  );
}
