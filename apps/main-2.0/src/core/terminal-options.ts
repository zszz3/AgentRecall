// Pure, renderer-safe terminal metadata. Must not import any node builtins so
// both the main process and the React renderer can share it.
export type TerminalChoice =
  | "SystemTerminal"
  | "Konsole"
  | "GnomeTerminal"
  | "Terminal"
  | "iTerm"
  | "Ghostty"
  | "WezTerm"
  | "Warp"
  | "WindowsTerminal"
  | "PowerShell"
  | "Cmd";

const MAC_TERMINALS: TerminalChoice[] = ["Terminal", "iTerm", "Ghostty", "WezTerm", "Warp"];
const WINDOWS_TERMINALS: TerminalChoice[] = ["WindowsTerminal", "PowerShell", "Cmd", "WezTerm"];

const TERMINAL_LABELS: Record<TerminalChoice, string> = {
  SystemTerminal: "System default terminal",
  Konsole: "Konsole",
  GnomeTerminal: "GNOME Terminal",
  Terminal: "Terminal",
  iTerm: "iTerm",
  Ghostty: "Ghostty",
  WezTerm: "WezTerm",
  Warp: "Warp",
  WindowsTerminal: "Windows Terminal",
  PowerShell: "PowerShell",
  Cmd: "Command Prompt",
};

function currentPlatform(): NodeJS.Platform {
  const platform = (globalThis as { process?: { platform?: NodeJS.Platform } }).process?.platform;
  return platform ?? "darwin";
}

export function terminalOptionsFor(platform: NodeJS.Platform = currentPlatform()): TerminalChoice[] {
  if (platform === "linux") return ["SystemTerminal", "Konsole", "GnomeTerminal"];
  return platform === "win32" ? [...WINDOWS_TERMINALS] : [...MAC_TERMINALS];
}

export function defaultTerminalFor(platform: NodeJS.Platform = currentPlatform()): TerminalChoice {
  if (platform === "linux") return "SystemTerminal";
  return platform === "win32" ? "PowerShell" : "Terminal";
}

export function normalizeTerminal(value: unknown, platform: NodeJS.Platform = currentPlatform()): TerminalChoice {
  const options = terminalOptionsFor(platform);
  return options.includes(value as TerminalChoice) ? (value as TerminalChoice) : defaultTerminalFor(platform);
}

// {label,value} pairs for a settings dropdown, filtered to the platform.
export function terminalSelectOptions(
  platform: NodeJS.Platform = currentPlatform(),
): Array<{ label: string; value: TerminalChoice }> {
  return terminalOptionsFor(platform).map((value) => ({ label: TERMINAL_LABELS[value], value }));
}
