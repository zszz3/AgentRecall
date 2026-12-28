import type { ModelCallChange, PromptEdit } from "../types";
import { isRecord, objectField, stringField, unknownField } from "./common";

const MAX_TOOL_NAMES = 5;
const MAX_EDIT_LINES = 4;
const LINE_LENGTH = 140;
/** Unchanged text shown before the first difference of a long line. */
const LINE_LEAD = 10;
/** How far back a file edit is looked for; a prompt is rebuilt with every message of the user. */
const MAX_REMEMBERED_CALLS = 400;

/** Lists the tools PI-Desktop lets the model use; it changes with the tools, not with the prompt. */
const TOOL_ACTIVATION = "tool_activation";
const INSTRUCTIONS_HEADING = "# Project instructions";
const TOOL_CATALOG_HEADING = "# On-demand tools";
const INSTRUCTION_FILE = /^## (\S.*\.(?:md|mdc|txt))$/u;
const MODEL_ENTRY = /^- `[^`]+\/[^`]+` — /u;

interface PromptLine {
  text: string;
  part: PromptEdit["part"];
  file?: string;
}

function promptLines(section: string, text: string): PromptLine[] {
  if (section.startsWith("skill")) return text.split("\n").map((line) => ({ text: line, part: "skills" }));
  let part: PromptEdit["part"] = "other";
  let file: string | undefined;
  return text.split("\n").map((line) => {
    const instructionFile = part === "file" || line === INSTRUCTIONS_HEADING ? INSTRUCTION_FILE.exec(line)?.[1] : undefined;
    if (line === INSTRUCTIONS_HEADING) part = "file";
    else if (line === TOOL_CATALOG_HEADING) part = "toolCatalog";
    if (instructionFile) file = instructionFile;
    if (part === "file") return { text: line, part: file ? part : "other", ...(file ? { file } : {}) };
    return { text: line, part: MODEL_ENTRY.test(line) ? "models" : part };
  });
}

/** Lines of `lines` that `others` does not contain as often. */
function linesMissingFrom(others: readonly PromptLine[], lines: readonly PromptLine[]): PromptLine[] {
  const counts = new Map<string, number>();
  for (const { text } of others) counts.set(text, (counts.get(text) ?? 0) + 1);
  return lines.filter(({ text }) => {
    const count = counts.get(text) ?? 0;
    if (count > 0) counts.set(text, count - 1);
    return count === 0 && text.trim() !== "";
  });
}

function firstDifference(left: string, right: string): number {
  let index = 0;
  while (index < left.length && left[index] === right[index]) index += 1;
  return index;
}

/** The list marker is dropped: next to `- ` and `+ ` it reads like another change. */
function excerpt(text: string, textDifference: number): string {
  const line = text.replace(/^\s*(?:[-*] )?/u, "");
  const difference = textDifference - (text.length - line.length);
  const start = line.length <= LINE_LENGTH ? 0 : Math.max(0, difference - LINE_LEAD);
  const end = start + LINE_LENGTH;
  return `${start > 0 ? "…" : ""}${line.slice(start, end)}${end < line.length ? "…" : ""}`;
}

interface Edit extends PromptEdit {
  /** Pieces of the new text that an edit of the file must contain. */
  evidence: string[];
}

function editsBetween(section: string, before: string, after: string): Edit[] {
  const oldLines = promptLines(section, before);
  const newLines = promptLines(section, after);
  const groups = new Map<string, { line: PromptLine; removed: string[]; added: string[] }>();
  const collect = (lines: PromptLine[], side: "removed" | "added") => {
    for (const line of lines) {
      const key = JSON.stringify([line.part, line.file]);
      const group = groups.get(key) ?? { line, removed: [], added: [] };
      group[side].push(line.text);
      groups.set(key, group);
    }
  };
  collect(linesMissingFrom(newLines, oldLines), "removed");
  collect(linesMissingFrom(oldLines, newLines), "added");
  return [...groups.values()].map(({ line: { part, file }, removed, added }) => {
    const lines: string[] = [];
    const evidence: string[] = [];
    for (let index = 0; index < Math.max(removed.length, added.length); index += 1) {
      const oldLine = removed[index];
      const newLine = added[index];
      const difference = oldLine !== undefined && newLine !== undefined ? firstDifference(oldLine, newLine) : 0;
      if (oldLine !== undefined) lines.push(`- ${excerpt(oldLine, difference)}`);
      if (newLine !== undefined) {
        lines.push(`+ ${excerpt(newLine, difference)}`);
        evidence.push(newLine.slice(Math.max(0, difference - 4), difference + 1).trim(), newLine.slice(difference, difference + 12).trim());
      }
    }
    return {
      part, ...(file ? { file } : {}), added: added.length, removed: removed.length, lines: lines.slice(0, MAX_EDIT_LINES),
      // Quotes and backslashes may be escaped inside a command.
      evidence: evidence.filter((piece) => piece.length >= 4 && !/["'`\\]/u.test(piece)),
    };
  });
}

/**
 * Follows the tools and the system prompt of one PI-Desktop session through its system records and
 * reports what they changed before a model call. Of the prompt it hands out only changed lines.
 */
export class PiDesktopPrompt {
  private readonly tools = new Set<string>();
  private readonly sections = new Map<string, string>();
  private readonly loadedBy = new Map<string, string>();
  private readonly calls: Array<{ callId: string; args: unknown }> = [];
  private readonly records: Array<{ modelSystem: unknown; at: number }> = [];
  private hasStarted = false;
  private pending: ModelCallChange | null = null;

  recordToolCall(callId: string, args: unknown, result: unknown): void {
    if (!callId) return;
    this.calls.push({ callId, args });
    if (this.calls.length > MAX_REMEMBERED_CALLS) this.calls.shift();
    const names = unknownField(objectField(result, "details"), "addedToolNames");
    for (const name of Array.isArray(names) ? names : []) if (typeof name === "string") this.loadedBy.set(name, callId);
  }

  addSystemRecord(modelSystem: unknown, at: number): void {
    this.records.push({ modelSystem, at });
  }

  /**
   * What changed since the last call of this method; null when nothing did. `at` is when the model call
   * started: a reply that loads tools is stored after the record of the tools it loaded, and did not have them yet.
   */
  takeChange(route: string, at: number): ModelCallChange | null {
    while (this.records.length > 0 && this.records[0]!.at <= at) this.applySystemRecord(this.records.shift()!.modelSystem);
    const change = this.pending;
    this.pending = null;
    return change?.toolsAdded && route ? { ...change, route } : change;
  }

  private applySystemRecord(modelSystem: unknown): void {
    // The first record is the prompt the session starts with, not a change to it.
    const isChange = this.hasStarted;
    this.hasStarted = true;
    let record: unknown;
    try {
      record = JSON.parse(stringField(modelSystem, "messageJson"));
    } catch {
      // Older records carry no payload; without one there is nothing to name.
      return;
    }
    const toolNames = (key: string) => {
      const tools = unknownField(record, key);
      return Array.isArray(tools) ? tools.map((tool) => stringField(tool, "name")) : [];
    };
    const removed = toolNames("toolsRemoved");
    const added = toolNames("toolsAdded");
    const sections = Object.entries(objectField(record, "sections") ?? {});
    if (isChange) this.pending = this.mergePending(removed, added, sections);
    for (const name of removed) this.tools.delete(name);
    for (const name of added) this.tools.add(name);
    for (const [name, text] of sections) {
      if (typeof text === "string") this.sections.set(name, text);
      else this.sections.delete(name);
    }
  }

  private mergePending(removed: string[], added: string[], sections: Array<[string, unknown]>): ModelCallChange | null {
    if (removed.length === 0 && added.length === 0 && sections.length === 0) return this.pending;
    const previous = this.pending ?? {};
    const updated = added.filter((name) => removed.includes(name));
    const loaded = added.filter((name) => !updated.includes(name));
    const toolsUpdated = (previous.toolsUpdated ?? 0) + updated.length;
    const toolsAdded = (previous.toolsAdded ?? 0) + loaded.length;
    const toolsRemoved = (previous.toolsRemoved ?? 0) + removed.length - updated.length;
    const toolNames = toolsUpdated > 0
      ? [...(previous.toolsUpdated ? previous.toolNames ?? [] : []), ...updated]
      : [...previous.toolNames ?? [], ...loaded];
    const loadedBy = toolsUpdated > 0 ? undefined : previous.loadedBy ?? loaded.map((name) => this.loadedBy.get(name)).find(Boolean);
    // Every Skill is its own section (`skill:<id>`); which one changed does not matter here.
    const names = [...new Set([...previous.sections ?? [], ...sections.map(([name]) => name.split(":", 1)[0]!)])];
    const edits = [...previous.edits ?? [], ...sections.filter(([name]) => name !== TOOL_ACTIVATION)
      .flatMap(([name, text]) => editsBetween(name, this.sections.get(name) ?? "", typeof text === "string" ? text : ""))
      .map(({ evidence, ...edit }): PromptEdit => {
        const callId = edit.file ? this.findWriter(edit.file, evidence) : undefined;
        return callId ? { ...edit, callId } : edit;
      })];
    return {
      ...(toolsAdded > 0 ? { toolsAdded } : {}),
      ...(toolsRemoved > 0 ? { toolsRemoved } : {}),
      ...(toolsUpdated > 0 ? { toolsUpdated } : {}),
      ...(toolNames.length > 0 ? { toolNames: toolNames.filter(Boolean).slice(0, MAX_TOOL_NAMES) } : {}),
      ...(loadedBy ? { loadedBy } : {}),
      ...(names.length > 0 ? { sections: names } : {}),
      ...(edits.length > 0 ? { edits } : {}),
    };
  }

  /** The latest tool call that names the file and contains a piece of its new text. */
  private findWriter(file: string, evidence: readonly string[]): string | undefined {
    const name = file.split(/[\\/]/u).at(-1)!;
    for (let index = this.calls.length - 1; index >= 0; index -= 1) {
      const { callId, args } = this.calls[index]!;
      const text = isRecord(args) ? JSON.stringify(args) : "";
      if (text.includes(name) && evidence.some((piece) => text.includes(piece))) return callId;
    }
    return undefined;
  }
}
