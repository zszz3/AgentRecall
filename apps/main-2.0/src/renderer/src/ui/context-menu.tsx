import { Fragment, useEffect, type ReactElement, type ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import { DropdownMenu } from "radix-ui";

export interface ContextMenuPoint {
  x: number;
  y: number;
}

export interface ContextMenuAction {
  key: string;
  label: string;
  icon?: ReactNode;
  danger?: boolean;
  /** Why the action is unavailable; shown under its label while the item stays disabled. */
  unavailable?: string;
  onSelect: () => void;
}

export interface ContextMenuGroup {
  key: string;
  label: string;
  icon?: ReactNode;
  items: readonly ContextMenuAction[];
}

export type ContextMenuEntry = ContextMenuAction | ContextMenuGroup | "separator";

/**
 * Menu opened at the pointer. Choosing an item, pressing Escape or anywhere outside closes it;
 * so does resizing or leaving the window, or scrolling the area it was opened in, since any of
 * those moves its target away.
 */
export function ContextMenu({ point, label, items, onClose }: {
  point: ContextMenuPoint;
  label: string;
  items: readonly ContextMenuEntry[];
  onClose: () => void;
}): ReactElement {
  useEffect(() => {
    const closeOnScroll = (event: Event): void => {
      if (event.target instanceof Element) {
        const area = event.target.getBoundingClientRect();
        const underPointer = point.x >= area.left && point.x <= area.right && point.y >= area.top && point.y <= area.bottom;
        if (!underPointer || event.target.closest('[role="menu"]')) return;
      }
      onClose();
    };
    window.addEventListener("scroll", closeOnScroll, true);
    window.addEventListener("resize", onClose);
    window.addEventListener("blur", onClose);
    return () => {
      window.removeEventListener("scroll", closeOnScroll, true);
      window.removeEventListener("resize", onClose);
      window.removeEventListener("blur", onClose);
    };
  }, [onClose, point.x, point.y]);

  return (
    <DropdownMenu.Root key={`${point.x}:${point.y}`} open modal={false} onOpenChange={(open) => { if (!open) onClose(); }}>
      <DropdownMenu.Trigger asChild>
        <span aria-hidden="true" style={{ position: "fixed", left: point.x, top: point.y }} />
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          className="context-menu"
          aria-label={label}
          align="start"
          collisionPadding={8}
          loop
          // The anchor is a bare point; focus belongs to whatever the chosen action opens.
          onCloseAutoFocus={(event) => event.preventDefault()}
        >
          {items.map((entry, index) => entry === "separator"
            ? <DropdownMenu.Separator key={index} className="context-menu-separator" />
            : (
                <Fragment key={entry.key}>
                  {"items" in entry ? (
                    <DropdownMenu.Sub>
                      <DropdownMenu.SubTrigger className="context-menu-item">
                        {entry.icon}<span>{entry.label}</span><ChevronRight size={13} className="context-menu-more" aria-hidden="true" />
                      </DropdownMenu.SubTrigger>
                      <DropdownMenu.Portal>
                        <DropdownMenu.SubContent className="context-menu" collisionPadding={8} sideOffset={2} alignOffset={-5} loop>
                          {entry.items.map((item) => <ActionItem key={item.key} item={item} />)}
                        </DropdownMenu.SubContent>
                      </DropdownMenu.Portal>
                    </DropdownMenu.Sub>
                  ) : <ActionItem item={entry} />}
                </Fragment>
              ))}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

function ActionItem({ item }: { item: ContextMenuAction }): ReactElement {
  return (
    <DropdownMenu.Item
      className={`context-menu-item ${item.danger ? "danger" : ""}`}
      disabled={item.unavailable !== undefined}
      onSelect={item.onSelect}
    >
      {item.icon}<span>{item.label}{item.unavailable ? <small>{item.unavailable}</small> : null}</span>
    </DropdownMenu.Item>
  );
}
