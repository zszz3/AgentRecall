import type { ContextMenuParams, MenuItemConstructorOptions } from "electron";

type TextContext = Pick<ContextMenuParams, "isEditable" | "selectionText"> & {
  editFlags: Pick<ContextMenuParams["editFlags"], "canCut" | "canCopy" | "canPaste" | "canSelectAll">;
};

/** Native editing menu for text the page has no menu of its own for; empty when there is nothing to act on. */
export function textContextMenuTemplate({ isEditable, selectionText, editFlags }: TextContext, zh: boolean): MenuItemConstructorOptions[] {
  const copy: MenuItemConstructorOptions = { role: "copy", label: zh ? "复制" : "Copy", enabled: editFlags.canCopy };
  if (!isEditable) return selectionText.trim() ? [copy] : [];
  return [
    { role: "cut", label: zh ? "剪切" : "Cut", enabled: editFlags.canCut },
    copy,
    { role: "paste", label: zh ? "粘贴" : "Paste", enabled: editFlags.canPaste },
    { type: "separator" },
    { role: "selectAll", label: zh ? "全选" : "Select All", enabled: editFlags.canSelectAll },
  ];
}
