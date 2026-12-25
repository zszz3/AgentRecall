import { describe, expect, it } from "vitest";
import { textContextMenuTemplate } from "./text-context-menu";

const editFlags = { canCut: false, canCopy: false, canPaste: true, canSelectAll: true };

describe("text context menu", () => {
  it("offers editing in text fields, copying for selected text, and nothing elsewhere", () => {
    expect(textContextMenuTemplate({ isEditable: true, selectionText: "", editFlags }, true)).toEqual([
      { role: "cut", label: "剪切", enabled: false },
      { role: "copy", label: "复制", enabled: false },
      { role: "paste", label: "粘贴", enabled: true },
      { type: "separator" },
      { role: "selectAll", label: "全选", enabled: true },
    ]);
    expect(textContextMenuTemplate({ isEditable: false, selectionText: "path", editFlags: { ...editFlags, canCopy: true } }, false))
      .toEqual([{ role: "copy", label: "Copy", enabled: true }]);
    expect(textContextMenuTemplate({ isEditable: false, selectionText: " ", editFlags }, false)).toEqual([]);
  });
});
