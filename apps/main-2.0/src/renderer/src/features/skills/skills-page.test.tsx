// @vitest-environment happy-dom

import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { WorkspaceConfig } from "@agentrecall/workspace-core";
import type { SkillTrigger } from "../../../../core/session-store";
import type { InstalledSkill, InstalledSkillsSnapshot, SkillCopy } from "../../../../core/skill-manager";
import type { ManagedSkill } from "../../../../core/managed-skill-library";
import type { TeamCatalog, TeamPayload, TeamReply, TeamRequest } from "../../../../shared/ipc/team-workspace";
import { SkillsPage } from "./skills-page";
import { useSkillsController } from "./use-skills-controller";

const repository = "https://github.com/example/assets";
const team = { id: "example", name: "Example", repository };
const config: WorkspaceConfig = { schemaVersion: 3, teamEnabled: true, defaultTeamId: null, teams: [team], projects: [], directories: [] };
const ok = (data: TeamPayload): TeamReply => ({ ok: true, data });
const teamCatalog = {
  projectId: "",
  root: null,
  installed: [],
  notice: null,
  assets: {
    teamId: team.id,
    repository,
    commit: "1".repeat(40),
    skills: [
      { id: "gamma", description: "Team gamma" },
      { id: "alpha", description: "Team alpha" },
    ],
    configuration: { instructions: [], mcpServers: [], environment: [] },
    documents: [],
    agentRoles: [],
    outcomes: [],
    organization: [],
  },
} as unknown as TeamCatalog;

let container: HTMLDivElement, root: Root;
let library: InstalledSkill[];
let listSkillImportCandidates: ReturnType<typeof vi.fn>;
let importLocalSkills: ReturnType<typeof vi.fn>;
let adoptLocalSkill: ReturnType<typeof vi.fn>;
let listSkillFiles: ReturnType<typeof vi.fn>;
let readSkillFile: ReturnType<typeof vi.fn>;
let updateManagedSkillFile: ReturnType<typeof vi.fn>;
let openSkillFile: ReturnType<typeof vi.fn>;
let deleteSkill: ReturnType<typeof vi.fn>;
let updateManagedSkillTargets: ReturnType<typeof vi.fn>;
let listSkillTriggers: ReturnType<typeof vi.fn>;
let onOpenTrigger: ReturnType<typeof vi.fn<(trigger: SkillTrigger) => void>>;
let triggers: SkillTrigger[];
let copies: SkillCopy[];
let teamApi: { request: ReturnType<typeof vi.fn> };

beforeEach(() => {
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
  const values = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, String(value)),
    removeItem: (key: string) => values.delete(key),
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  library = [managed("alpha")];
  copies = [{ name: "beta", folder: "beta", source: "codex-user", path: "fixtures/codex/skills/beta" }];
  const use = { skill: "beta", source: "codex-cli" as const, sessionKey: "codex:s", sessionTitle: "Fix login", projectPath: "/work/app", turnId: "t", turnIndex: 0 };
  const noon = new Date().setHours(12, 0, 0, 0);
  triggers = [{ ...use, occurredAt: noon, spanId: "1", prompt: "ship it" }, { ...use, occurredAt: noon - 1, spanId: "2", prompt: null }];
  listSkillTriggers = vi.fn(async () => triggers);
  onOpenTrigger = vi.fn<(trigger: SkillTrigger) => void>();
  updateManagedSkillTargets = vi.fn(async () => ({ retainedBackupPaths: [] }));
  listSkillImportCandidates = vi.fn(async () => snapshot(skill("alpha"), skill("beta"), skill("system-tool", "codex-system")));
  importLocalSkills = vi.fn(async () => {
    library = [...library, managed("beta")];
    return [{ managedId: "beta", status: "imported" }];
  });
  adoptLocalSkill = vi.fn(async (_skillPath: string, toggleTarget?: string) => {
    const adopted = managed("beta", toggleTarget ? [toggleTarget] : ["codex"]);
    library = [...library, adopted];
    return adopted;
  });
  listSkillFiles = vi.fn(async () => [{ path: "SKILL.md", bytes: 12 }, { path: "scripts/run.sh", bytes: 24 }]);
  readSkillFile = vi.fn(async (_path: string, relativePath: string) => ({ path: relativePath, content: "echo ok", encoding: "utf8", bytes: 7, truncated: false }));
  updateManagedSkillFile = vi.fn(async (_id: string, relativePath: string, content: string) => ({ path: relativePath, content, encoding: "utf8", bytes: content.length, truncated: false }));
  openSkillFile = vi.fn(async () => undefined);
  deleteSkill = vi.fn(async (skillPath: string) => ({ deletedPath: skillPath.replace(/\/SKILL\.md$/, ""), skillName: "beta", retainedBackupPaths: [] }));
  teamApi = {
    request: vi.fn(async (input: TeamRequest): Promise<TeamReply> => {
      if (input.action === "snapshot") return ok({ kind: "snapshot", value: { config, directories: [], busy: false } });
      if (input.action === "catalog") return ok({ kind: "catalog", value: teamCatalog });
      if (input.action === "skill-preview") {
        return ok({
          kind: "skill-preview",
          value: {
            teamId: team.id,
            repository,
            commit: "1".repeat(40),
            id: "gamma",
            description: "Team gamma",
            file: "SKILL.md",
            content: "# Gamma steps",
            encoding: "utf8",
            files: [{ path: "SKILL.md", bytes: 13, executable: false }],
          },
        } as TeamPayload);
      }
      if (input.action === "skill-copy") return ok({ kind: "complete", message: "已把「gamma」加入 Skill 库。", backups: [] });
      if (input.action === "workspace-stage") return ok({ kind: "workspace-changes", value: [] });
      return ok({ kind: "cancelled" });
    }),
  };
  Object.defineProperty(window, "sessionSearch", {
    configurable: true,
    value: {
      deleteSkill,
      getSkillSyncSnapshot: vi.fn(async () => ({ status: { kind: "unconfigured" as const, setupSql: "", remediation: "settings" as const, message: "" }, remoteSkillGroups: [], bindings: [], scannedAt: 0 })),
      importLocalSkills,
      adoptLocalSkill,
      updateManagedSkillTargets,
      listSkillTriggers,
      listSkillFiles,
      readSkillFile,
      updateManagedSkillFile,
      openSkillFile,
      listSkillImportCandidates,
      listSkills: vi.fn(async () => snapshot(...library)),
    },
  });
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("lists used Skills first and opens the step behind a use", async () => {
  await render();

  expect(rows()).toEqual(["beta2"]);
  expect(sections()).toEqual(["Used", "Not used", "Team"]);
  expect(container.querySelector(".skill-head h2")?.textContent).toBe("beta");
  expect(container.querySelector(".skill-chart")?.textContent).toContain("2usesActive on 1 of the last 90 days");
  const uses = [...container.querySelectorAll<HTMLButtonElement>(".skill-history li button")];
  expect(uses.map((node) => node.textContent)).toEqual([expect.stringContaining("Fix login“ship it”app"), expect.stringContaining("Fix loginIn a subagentapp")]);

  await act(async () => uses[0]!.click());
  expect(onOpenTrigger).toHaveBeenCalledWith(triggers[0]);
});

it("shows the content of a Skill that has not been used, and keeps sections open independently", async () => {
  await render();
  await openSection("Not used");
  expect(rows()).toEqual(["beta2", "alpha", "system-tool"]);

  // Collapsing "Used" leaves "Not used" open instead of toggling mutually exclusively.
  await openSection("Used");
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 250)); });
  expect(rows()).toEqual(["alpha", "system-tool"]);

  await act(async () => row("alpha").click());
  expect(container.querySelector(".skill-chart")).toBeNull();
  expect(container.querySelector(".catalog-markdown")?.textContent).toContain("alpha");

  await act(async () => { const input = container.querySelector<HTMLInputElement>('input[type="search"]')!; Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "gam"); input.dispatchEvent(new Event("input", { bubbles: true })); });
  expect(rows()).toEqual(["gammaExample"]);
});

it("adds a Skill to an agent and takes it out again", async () => {
  await render();
  // beta is only in Codex: it is copied into the library on the way.
  await act(async () => button("Add to another agent").click());
  expect(menuItems()).toEqual(["Claude Code"]);
  await act(async () => menuItem("Claude Code").click());
  expect(adoptLocalSkill).toHaveBeenCalledWith("fixtures/codex/skills/beta/SKILL.md", "claude");
  expect(container.querySelector(".skill-notice-bar")?.textContent).toBe("Added to Claude Code.");

  library = [managed("alpha", ["claude"])];
  copies = [{ name: "alpha", folder: "alpha", source: "claude-user", path: "fixtures/claude/skills/alpha" }];
  await act(async () => button("Add a Skill").click());
  await act(async () => menuItem("Look for Skills again").click());
  await openSection("Not used");
  await act(async () => row("alpha").click());
  await act(async () => button("Claude Code").click());
  await act(async () => menuItem("Remove from Claude Code").click());
  expect(updateManagedSkillTargets).toHaveBeenCalledWith("alpha", [], []);
});

it("shares a library Skill to the team and saves an edit of SKILL.md", async () => {
  const onOpenTeamSpace = vi.fn();
  await render(onOpenTeamSpace);
  await openSection("Not used");
  await act(async () => row("alpha").click());

  await act(async () => button("Share to team").click());
  expect(teamApi.request).toHaveBeenCalledWith({
    action: "workspace-stage", scope: { teamId: team.id, repository }, items: [{ kind: "library-skill", key: "library-skill:alpha", skill: "alpha" }],
  });
  await act(async () => button("Open Team Space").click());
  expect(onOpenTeamSpace).toHaveBeenCalledOnce();

  await act(async () => button("Edit").click());
  const editor = container.querySelector<HTMLTextAreaElement>(".skill-inline-editor")!;
  expect(editor.value).toBe("# alpha");
  await act(async () => button("Save").click());
  expect(updateManagedSkillFile).toHaveBeenCalledWith("alpha", "SKILL.md", "# alpha");
});

it("deletes an agent's copy only after confirming and never offers it for a Codex system Skill", async () => {
  await render();
  await openMore();
  await act(async () => menuItem("Delete…").click());
  expect(deleteSkill).not.toHaveBeenCalled();
  expect(container.querySelector(".catalog-confirm")?.textContent).toContain("fixtures/codex/skills/beta");
  await act(async () => button("Delete", container.querySelector(".catalog-confirm")!).click());
  expect(deleteSkill).toHaveBeenCalledWith("fixtures/codex/skills/beta/SKILL.md");

  await openSection("Not used");
  await act(async () => row("system-tool").click());
  await openMore();
  expect(menuItems()).not.toContain("Delete…");
  expect(container.querySelector(".skill-place.is-add")).toBeNull();
});

it("deletes the copy of the project it was opened from", async () => {
  const inProject = (name: string) => ({
    ...skill("shared-skill", "claude-project"), path: `/work/${name}/.claude/skills/shared-skill/SKILL.md`,
    directoryPath: `/work/${name}/.claude/skills/shared-skill`, rootPath: `/work/${name}/.claude/skills`,
  });
  listSkillImportCandidates.mockImplementation(async () => snapshot(inProject("one"), inProject("two")));
  await render();
  await openSection("In projects");
  await act(async () => container.querySelectorAll<HTMLButtonElement>('[aria-label="In projects"] .skill-row')[1]!.click());
  expect(container.querySelector(".skill-places")?.textContent).toContain("two");
  await openMore();
  await act(async () => menuItem("Delete…").click());
  await act(async () => button("Delete", container.querySelector(".catalog-confirm")!).click());
  expect(deleteSkill).toHaveBeenCalledWith("/work/two/.claude/skills/shared-skill/SKILL.md");
});

it("previews a team Skill and gets a local copy", async () => {
  await render();
  await openSection("Team");
  expect(rows()).toEqual(["beta2", "alpha", "gamma"]);
  await act(async () => row("gamma").click());
  expect(container.querySelector(".catalog-markdown")?.textContent).toContain("Gamma steps");
  await act(async () => button("Get a local copy").click());
  expect(teamApi.request).toHaveBeenCalledWith({ action: "skill-copy", scope: { teamId: team.id, repository }, id: "gamma" });
});

it("keeps the list usable when the uses cannot be read", async () => {
  listSkillTriggers.mockRejectedValue(new Error("Index is busy."));
  await render();
  expect(container.textContent).toContain("Index is busy.");
  expect(rows()).toContain("beta");
});

function Harness({ onOpenTeamSpace }: { onOpenTeamSpace?(): void }) {
  const skills = useSkillsController("en");
  const { ensureLoaded } = skills;
  useEffect(() => { ensureLoaded(); }, [ensureLoaded]);
  return <SkillsPage
    active
    snapshot={skills.snapshot} syncSnapshot={skills.syncSnapshot} loading={skills.loading} feedback={skills.feedback}
    localSnapshot={skills.localSnapshot} localLoading={skills.localLoading} localError={skills.localError}
    language="en" revealLabel="Finder" teamApi={teamApi as never} onOpenTeamSpace={onOpenTeamSpace}
    onOpenTrigger={onOpenTrigger}
    onRefresh={() => void skills.load({ silent: true })} onEnsureLocalLoaded={skills.ensureLocalLoaded}
    onRefreshLoadedLocal={skills.refreshLoadedLocal} onRefreshLocal={skills.refreshLocal}
    onUpload={async () => null} onInstallRemote={async () => undefined} onFetchVersion={async () => { throw new Error("Not used by this test."); }}
    onRefreshRemote={() => undefined} onCopySetupSql={() => undefined} onOpenSqlEditor={() => undefined}
    onCopyPath={() => undefined} onReveal={() => undefined} onDelete={skills.deleteSkill}
  />;
}

async function render(onOpenTeamSpace?: () => void) {
  await act(async () => root.render(<Harness onOpenTeamSpace={onOpenTeamSpace} />));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}
const sections = () => [...container.querySelectorAll(".skill-section-head > span")].map((node) => node.textContent);
const rows = () => [...container.querySelectorAll(".skill-row")].map((node) => node.textContent);
function row(name: string) {
  const found = [...container.querySelectorAll<HTMLButtonElement>(".skill-row")].find((node) => node.title === name);
  if (!found) throw new Error(`Missing row ${name}`);
  return found;
}
async function openSection(title: string) {
  await act(async () => [...container.querySelectorAll<HTMLButtonElement>(".skill-section-head")].find((node) => node.querySelector("span")?.textContent === title)!.click());
}
function button(label: string, scope: ParentNode = container) {
  const found = [...scope.querySelectorAll<HTMLButtonElement>("button")].find((node) => node.textContent?.trim() === label || node.getAttribute("aria-label") === label);
  if (!found) throw new Error(`Missing button ${label}`);
  return found;
}
async function openMore() { await act(async () => button("More actions", container.querySelector(".skill-head-actions")!).click()); }
const menuItems = () => [...document.querySelectorAll('[role="menuitem"]')].map((node) => node.textContent);
function menuItem(label: string) {
  const found = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((node) => node.textContent?.startsWith(label));
  if (!found) throw new Error(`Missing menu item ${label}`);
  return found;
}

function snapshot(...skills: InstalledSkill[]): InstalledSkillsSnapshot {
  return { skills, copies, agents: ["codex", "claude"], roots: [], scannedAt: 1 };
}

function skill(name: string, source: InstalledSkill["source"] = "codex-user"): InstalledSkill {
  return {
    id: `codex:${name}`, name, description: `${name} description`, agent: "codex", source,
    path: `fixtures/codex/skills/${name}/SKILL.md`, directoryPath: `fixtures/codex/skills/${name}`, rootPath: "fixtures/codex/skills",
    markdown: `# ${name}`, mtimeMs: 1,
  };
}

function managed(name: string, installedTargets: string[] = []): ManagedSkill {
  return {
    ...skill(name),
    id: `agent-recall-v2:${name}`,
    source: "agent-recall-v2",
    path: `library/${name}/SKILL.md`,
    directoryPath: `library/${name}`,
    rootPath: "library",
    managedId: name,
    origin: { kind: "local", label: "Codex" },
    categoryId: null,
    installations: [
      { target: "codex", path: `fixtures/codex/skills/${name}`, state: installedTargets.includes("codex") ? "installed" : "not-installed", detected: true },
      { target: "claude", path: `fixtures/claude/skills/${name}`, state: installedTargets.includes("claude") ? "installed" : "not-installed", detected: true },
      { target: "pi", path: `fixtures/pi/skills/${name}`, state: "not-installed", detected: false },
    ],
  } as ManagedSkill;
}
