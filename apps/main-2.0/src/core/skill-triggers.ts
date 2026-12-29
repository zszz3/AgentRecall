import { toolCallParts } from "./observability-issues";
import type { SessionSource } from "./types";

/** Agents without a Skill tool: they follow a Skill by reading its SKILL.md. Elsewhere that read is only work on the file. */
const READS_SKILL_FILE: ReadonlySet<SessionSource> = new Set<SessionSource>([
  "codex-cli", "codex-app", "tcodex-cli", "antigravity", "antigravity-cli", "cursor-agent", "openclaw", "pi-cli", "omp-cli",
]);
const NAME_KEYS = ["skill", "name", "id"] as const;
const FILE_READS = new Set(["read", "read_file", "readfile", "view_file"]);
const PATH_KEYS = ["path", "Path", "file_path", "filePath", "AbsolutePath", "target_file"] as const;
const COMMAND_KEYS = ["cmd", "command", "CommandLine"] as const;
const SKILL_FILE = /([^/\\\s"'`]+)[/\\]SKILL\.md\b/iu;
const PRINTS_FILE = /^(?:\S*[/\\])?(?:(?:cat|head|tail|less|more|bat|type|get-content|gc)(?:\.exe)?\s|sed\s+(?:-\S+\s+)*-n\s)/iu;
const CHAINS_OR_WRITES = /&&|\|\||[;\n>]/u;
const CODEX_SKILL_MESSAGE = /^<skill>\s*<name>([^<]+)<\/name>/u;

function field(input: unknown, keys: readonly string[]): string {
  // Arguments cut off while they were stored no longer parse; the field itself is still there.
  if (typeof input === "string") {
    const value = new RegExp(`"(?:${keys.join("|")})"\\s*:\\s*("(?:[^"\\\\]|\\\\.)*")`, "u").exec(input)?.[1];
    return value ? (JSON.parse(value) as string).trim() : "";
  }
  if (!input || typeof input !== "object") return "";
  const record = input as Record<string, unknown>;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return value.trim();
    if (Array.isArray(value) && value.every((item) => typeof item === "string")) return value.join(" ");
  }
  return "";
}

/** The Skill a successful tool call started, given its recorded arguments; null when it started none. */
export function triggeredSkill(source: SessionSource, tool: string, recordedInput: string): string | null {
  const { input } = toolCallParts(recordedInput);
  const name = tool.trim().toLowerCase();
  if (name === "skill" || name === "activate_skill") return field(input, NAME_KEYS) || null;
  if (!READS_SKILL_FILE.has(source)) return null;
  if (FILE_READS.has(name)) return SKILL_FILE.exec(field(input, PATH_KEYS))?.[1] ?? null;
  const command = field(input, COMMAND_KEYS);
  return PRINTS_FILE.test(command) && !CHAINS_OR_WRITES.test(command) ? SKILL_FILE.exec(command)?.[1] ?? null : null;
}

/** Codex puts the Skill that a `$name` in the prompt asks for into a message of its own. */
export function skillOfCodexMessage(text: string): string | null {
  return CODEX_SKILL_MESSAGE.exec(text)?.[1]?.trim() || null;
}
