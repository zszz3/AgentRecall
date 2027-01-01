import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { deleteInstalledSkill, listInstalledSkills } from "./skill-manager";

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

describe("listInstalledSkills", () => {
  it("scans all user-level agent roots when localAgentRootsOnly is set while skipping project and plugin dirs", () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-recall-local-skill-scan-"));
    temporaryDirectories.push(homeDir);
    const codexHome = path.join(homeDir, ".codex");
    const projectDir = path.join(homeDir, "project");

    writeSkill(path.join(codexHome, "skills", "codex-user"), "Codex user");
    writeSkill(path.join(codexHome, "skills", ".system", "codex-system"), "Codex system");
    writeSkill(path.join(homeDir, ".claude", "skills", "claude-user"), "Claude user");
    writeSkill(path.join(homeDir, ".agents", "skills", "shared"), "Shared");
    writeSkill(path.join(homeDir, ".qoder", "skills", "qoder-user"), "Qoder user");
    writeSkill(path.join(homeDir, ".pi", "agent", "skills", "pi-user"), "Pi user");
    writeSkill(path.join(projectDir, ".codex", "skills", "project-skill"), "Project Skill");
    writeSkill(
      path.join(homeDir, ".claude", "plugins", "marketplaces", "official", "plugins", "example", "skills", "plugin-skill"),
      "Plugin Skill",
    );

    const snapshot = listInstalledSkills({
      homeDir,
      codexHome,
      projectDirs: [projectDir],
      localAgentRootsOnly: true,
    });

    expect(snapshot.skills.map((skill) => skill.name)).toEqual([
      "Claude user",
      "Codex system",
      "Codex user",
      "Pi user",
      "Qoder user",
      "Shared",
    ]);
    expect(snapshot.roots.map((root) => root.source)).toEqual([
      "codex-user",
      "codex-system",
      "codex-shared",
      "claude-user",
      "antigravity-user",
      "deepseek-user",
      "zcode-user",
      "cursor-user",
      "codebuddy-user",
      "qoder-user",
      "trae-user",
      "pi-user",
    ]);
  });

  it("reports every place a Skill is in, including linked folders and single files", () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-recall-skill-copies-"));
    temporaryDirectories.push(homeDir);
    const shared = path.join(homeDir, ".agents", "skills");
    const claude = path.join(homeDir, ".claude", "skills");
    writeSkill(path.join(shared, "lark-doc"), "lark-doc");
    writeSkill(path.join(homeDir, "repos", "diataxis"), "diataxis");
    fs.mkdirSync(claude, { recursive: true });
    for (const [target, name] of [[path.join(shared, "lark-doc"), "lark-doc"], [path.join(homeDir, "repos", "diataxis"), "diataxis"], [homeDir, "loop"]] as const) {
      fs.symlinkSync(target, path.join(claude, name), process.platform === "win32" ? "junction" : "dir");
    }
    fs.writeFileSync(path.join(shared, "tdd.md"), "---\nname: tdd\ndescription: Write the test first\n---\nBody\n");
    fs.writeFileSync(path.join(shared, "README.md"), "# Not a Skill\n");

    const snapshot = listInstalledSkills({ homeDir, codexHome: path.join(homeDir, ".codex"), localAgentRootsOnly: true });

    expect(snapshot.skills.map((skill) => skill.name)).toEqual(["diataxis", "lark-doc", "tdd"]);
    expect(snapshot.copies).toEqual([
      { name: "lark-doc", folder: "lark-doc", source: "codex-shared", path: path.join(shared, "lark-doc") },
      { name: "tdd", folder: "tdd", source: "codex-shared", path: path.join(shared, "tdd.md") },
      { name: "diataxis", folder: "diataxis", source: "claude-user", path: path.join(claude, "diataxis") },
      { name: "lark-doc", folder: "lark-doc", source: "claude-user", path: path.join(claude, "lark-doc") },
    ]);
  });

  it("skips only root-level managed Skill backup directories", () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-recall-skill-scan-"));
    temporaryDirectories.push(homeDir);
    const codexHome = path.join(homeDir, ".codex");
    const skillsRoot = path.join(codexHome, "skills");
    const backupUuid = "123e4567-e89b-42d3-a456-426614174000";
    const nestedBackupUuid = "223e4567-e89b-42d3-a456-426614174000";

    writeSkill(
      path.join(skillsRoot, `.managed-skill.agent-recall-backup-${backupUuid}`),
      "Root backup",
    );
    writeSkill(
      path.join(skillsRoot, `.nested-backup.agent-recall-backup-${nestedBackupUuid}`, "child"),
      "Nested inside root backup",
    );
    writeSkill(
      path.join(skillsRoot, `.Remote-Skill.agent-recall-backup-4321-${backupUuid}`),
      "PID backup",
    );
    writeSkill(path.join(skillsRoot, ".hidden-skill"), "Hidden Skill");
    writeSkill(
      path.join(skillsRoot, ".similar.agent-recall-backup-not-a-uuid"),
      "Similar non-backup Skill",
    );
    writeSkill(
      path.join(skillsRoot, ".similar.agent-recall-backup-123e4567-e89b-12d3-a456-426614174000"),
      "Non-v4 backup-like Skill",
    );
    writeSkill(
      path.join(skillsRoot, ".similar.agent-recall-backup-123E4567-E89B-42D3-A456-426614174000"),
      "Uppercase backup-like Skill",
    );
    writeSkill(
      path.join(skillsRoot, "collection", `.nested.agent-recall-backup-${backupUuid}`),
      "Nested backup",
    );
    writeSkill(path.join(skillsRoot, "collection", ".nested-hidden-skill"), "Nested hidden Skill");

    const snapshot = listInstalledSkills({
      homeDir,
      codexHome,
      projectDirs: [],
      claudePluginsDir: path.join(homeDir, ".claude", "plugins"),
    });

    expect(snapshot.skills.map((skill) => skill.name)).toEqual([
      "Hidden Skill",
      "Nested hidden Skill",
      "Non-v4 backup-like Skill",
      "Similar non-backup Skill",
      "Uppercase backup-like Skill",
    ]);
    expect(snapshot.skills.some((skill) => skill.name === "Root backup")).toBe(false);
    expect(snapshot.skills.some((skill) => skill.name === "Nested inside root backup")).toBe(false);
    expect(snapshot.skills.some((skill) => skill.name === "PID backup")).toBe(false);
    expect(snapshot.skills.some((skill) => skill.name === "Nested backup")).toBe(false);
    expect(snapshot.roots.find((root) => root.source === "codex-user")?.skillCount).toBe(5);
  });
});

describe("deleteInstalledSkill", () => {
  it("deletes a user Skill directory found under a managed root", () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-recall-delete-local-skill-"));
    temporaryDirectories.push(homeDir);
    const codexHome = path.join(homeDir, ".codex");
    const directoryPath = path.join(codexHome, "skills", "fixture-skill");
    const skillPath = writeSkill(directoryPath, "Fixture Skill");

    const result = deleteInstalledSkill(skillPath, { homeDir, codexHome, projectDirs: [] });

    expect(result).toEqual({
      deletedPath: directoryPath,
      skillName: "Fixture Skill",
      retainedBackupPaths: [],
    });
    expect(fs.existsSync(directoryPath)).toBe(false);
  });

  it("deletes a single-file Skill or a link without touching anything else", () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-recall-skill-delete-"));
    temporaryDirectories.push(homeDir);
    const options = { homeDir, codexHome: path.join(homeDir, ".codex"), localAgentRootsOnly: true };
    const shared = path.join(homeDir, ".agents", "skills");
    const source = path.join(homeDir, "repos", "linked");
    writeSkill(path.join(shared, "kept"), "kept");
    writeSkill(source, "linked");
    fs.writeFileSync(path.join(shared, "tdd.md"), "---\nname: tdd\ndescription: Write the test first\n---\n");
    fs.symlinkSync(source, path.join(shared, "linked"), process.platform === "win32" ? "junction" : "dir");

    deleteInstalledSkill(path.join(shared, "tdd.md"), options);
    deleteInstalledSkill(path.join(shared, "linked", "SKILL.md"), options);

    expect(fs.readdirSync(shared)).toEqual(["kept"]);
    expect(fs.existsSync(path.join(source, "SKILL.md"))).toBe(true);
  });

  it("refuses to delete bundled Codex system Skills", () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-recall-delete-system-skill-"));
    temporaryDirectories.push(homeDir);
    const codexHome = path.join(homeDir, ".codex");
    const directoryPath = path.join(codexHome, "skills", ".system", "fixture-system-skill");
    const skillPath = writeSkill(directoryPath, "Fixture System Skill");

    expect(() => deleteInstalledSkill(skillPath, { homeDir, codexHome, projectDirs: [] }))
      .toThrow("Codex system skills cannot be deleted from this app.");
    expect(fs.existsSync(directoryPath)).toBe(true);
  });

  it("parses folded (>-) and literal (|) YAML block scalar descriptions without reading nested keys", () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-recall-skill-yaml-blocks-"));
    temporaryDirectories.push(homeDir);
    const shared = path.join(homeDir, ".agents", "skills");
    const foldedDir = path.join(shared, "campus-proxy-doctor");
    const literalDir = path.join(shared, "multi-line-skill");
    fs.mkdirSync(foldedDir, { recursive: true });
    fs.mkdirSync(literalDir, { recursive: true });
    fs.writeFileSync(
      path.join(foldedDir, "SKILL.md"),
      [
        "---",
        "name: campus-proxy-doctor",
        "description: >-",
        "  Diagnose and repair unstable Clash/Mihomo desktop",
        "  and mobile proxy setups.",
        "",
        "  Works on campus networks.",
        "metadata:",
        "  name: nested-wrong-name",
        "---",
        "# Body",
        "",
      ].join("\n"),
      "utf8",
    );
    fs.writeFileSync(
      path.join(literalDir, "SKILL.md"),
      [
        "---",
        "name: multi-line-skill",
        "description: |",
        "  First line",
        "  Second line",
        "---",
        "# Body",
        "",
      ].join("\n"),
      "utf8",
    );

    const snapshot = listInstalledSkills({ homeDir, codexHome: path.join(homeDir, ".codex"), localAgentRootsOnly: true });
    const folded = snapshot.skills.find((skill) => skill.name === "campus-proxy-doctor");
    const literal = snapshot.skills.find((skill) => skill.name === "multi-line-skill");

    expect(folded?.description).toBe("Diagnose and repair unstable Clash/Mihomo desktop and mobile proxy setups.\n\nWorks on campus networks.");
    expect(literal?.description).toBe("First line\nSecond line");
  });

  it("refuses to delete read-only Claude plugin Skills", () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-recall-delete-plugin-skill-"));
    temporaryDirectories.push(homeDir);
    const codexHome = path.join(homeDir, ".codex");
    const claudePluginsDir = path.join(homeDir, ".claude", "plugins");
    const directoryPath = path.join(claudePluginsDir, "cache", "demo-plugin", "skills", "fixture-plugin-skill");
    const skillPath = writeSkill(directoryPath, "Fixture Plugin Skill");
    fs.mkdirSync(claudePluginsDir, { recursive: true });
    fs.writeFileSync(
      path.join(claudePluginsDir, "installed_plugins.json"),
      JSON.stringify({
        plugins: {
          "demo-plugin@local": [{ installPath: path.join(claudePluginsDir, "cache", "demo-plugin") }],
        },
      }),
      "utf8",
    );

    expect(() => deleteInstalledSkill(skillPath, { homeDir, codexHome, claudePluginsDir, projectDirs: [] }))
      .toThrow("Claude plugin skills cannot be deleted from this app.");
    expect(fs.existsSync(directoryPath)).toBe(true);
  });
});

function writeSkill(directoryPath: string, name: string): string {
  fs.mkdirSync(directoryPath, { recursive: true });
  const skillPath = path.join(directoryPath, "SKILL.md");
  fs.writeFileSync(
    skillPath,
    `---\nname: ${name}\ndescription: fixture\n---\n# ${name}\n`,
    "utf8",
  );
  return skillPath;
}
