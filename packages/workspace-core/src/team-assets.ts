import { z } from "zod";
import { isDeepStrictEqual } from "node:util";
import { skillFromFiles } from "./asset-format.js";
import { inspectAssetChange } from "./asset-inspection.js";
import fs from "node:fs/promises";
import { MAX_CONFIGURATION_PREVIEW_BYTES, type ConfigurationPreview } from "./configuration-format.js";
import { revision as assetRevision } from "./asset-paths.js";
import { renameSync, rmSync } from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { WorkspaceService, sameOptionalLocalPath } from "./workspace.js";
import { WorkspaceError, hasErrorCode } from "./errors.js";
import { GitAssetSource, MAX_ACTIVITY, type AssetTransport, type TeamActivityEntry } from "./git-assets.js";
import { MAX_SNAPSHOT_BYTES, validateSnapshot, assetChangeSchema, type AssetChange, type AssetSnapshot, type WorkConfig } from "./asset-format.js";
import { readBoundedJson, withAssetLock } from "./asset-storage.js";
import { assertNoPlaintextSecrets } from "./secret-guard.js";
import { reviewRulesChangeSchema, type ReviewRulesChange } from "./review-rules.js";
import { canonicalGitHubRepository, inspectCheckout } from "./git.js";
import { distributeTeamAssets, validatePullReport, MAX_PULL_REPORT_BYTES, type TeamPullReport } from "./team-pull.js";
import { TeamTrustStore, trustItems, type TrustDecision } from "./team-trust.js";
import { ProjectWorkConfigs } from "./project-work-configs.js";
import { diffProjectSkill, listSkillBackups, installProjectSkills, prepareSkillInstall, previewSkillInstall, rollbackProjectSkill, skillDestination, uninstallProjectSkill, type ProjectSkillTarget } from "./project-skills.js";

const localAssetKey = (change: Exclude<AssetChange, { kind: "batch" }>) => `${change.kind}:${change.kind === "environment" ? change.value.name : change.value.id}`;

type Context = { team: import("./config.js").TeamSpace; project: import("./config.js").ProjectBinding | null; directory?: import("./config.js").DirectoryConnection | null };
export type TeamActivity = { repository: string; entries: TeamActivityEntry[]; members: Array<{ name: string; email: string; commits: number; lastActive: number }>; limited: boolean };
type AssetSelection = ({ projectId: string; root: string | null } | { teamId: string; connectionId?: string }) & { directory?: string; repository?: string };

export class TeamAssetService {
  private readonly cacheDirectory: string;
  constructor(private readonly workspace: WorkspaceService, private readonly source = new GitAssetSource(), private readonly selection?: AssetSelection) {
    this.cacheDirectory = path.join(path.dirname(workspace.store.filePath), "assets");
  }

  async initialize(repository: string, name?: string, transport: AssetTransport = "https", signal?: AbortSignal) {
    const canonical = canonicalGitHubRepository(repository);
    if (!["https", "ssh"].includes(transport) || name !== undefined && (!name.trim() || name.trim().length > 200)) {
      throw new WorkspaceError("INVALID_ARGUMENTS", "请使用 https 或 ssh，名称需为 1—200 个字符。");
    }
    if (signal?.aborted) throw new WorkspaceError("CANCELLED", "初始化已取消。");
    const before = await this.workspace.store.initialize();
    if (before.teams.filter((team) => team.repository === canonical).length > 1) {
      throw new WorkspaceError("AMBIGUOUS_TEAM", "这个仓库已登记为多个团队，请先整理重复的团队配置后再初始化。");
    }
    const directory = path.dirname(this.workspace.store.filePath);
    const staging = path.join(directory, "initialization");
    // Separate lock target: config writes acquire their own lock while init is in flight.
    return withAssetLock(staging, ".init.lock", async (assertOwned) => {
      const scratch = await fs.mkdtemp(path.join(staging, ".init-"));
      let remoteReady = false;
      let localReady = false;
      try {
        const result = await this.source.initialize(canonical, scratch, transport, assertOwned, signal);
        remoteReady = true;
        let config;
        try {
          config = await this.workspace.store.update((current) => {
            assertOwned();
            if (signal?.aborted) throw new WorkspaceError("CANCELLED", "初始化已取消。");
            const matches = current.teams.filter((team) => team.repository === canonical);
            if (matches.length > 1) throw new WorkspaceError("AMBIGUOUS_TEAM", "这个仓库对应多个团队，请先整理重复配置。");
            if (matches.length) return current;
            return { ...current, schemaVersion: 4, directories: this.workspace.directoryConnections(current), teams: [...current.teams, { id: `team-${randomUUID()}`, name: name?.trim() ?? canonical.slice("https://github.com/".length), repository: canonical, transport }] };
          });
          localReady = true;
        } catch {
          throw new WorkspaceError("INIT_LOCAL_CONFIG_FAILED", "远端资产仓库已就绪，但本地团队配置未保存。请检查配置文件、权限或锁后重新执行 init；不会覆盖远端已有内容。", { repository: canonical, commit: result.snapshot.commit, remoteCreated: result.created });
        }
        return {
          team: config.teams.find((team) => team.repository === canonical)!,
          created: result.created, commit: result.snapshot.commit, teamEnabled: config.teamEnabled,
          skills: result.snapshot.skills.length,
          workConfigs: "workConfigs" in result.snapshot ? result.snapshot.workConfigs.length : 0,
        };
      } finally {
        try { await fs.rm(scratch, { recursive: true, force: true }); }
        catch { throw new WorkspaceError("INIT_CLEANUP_FAILED", "初始化临时目录未能清理，请检查目录权限并重试。", { directory: scratch, remoteReady, localReady }); }
      }
    });
  }

  private async currentTeam(directory: string, projectId?: string): Promise<Context> {
    if (this.selection && "teamId" in this.selection) {
      const selected = await this.workspace.teamContext(this.selection.teamId, this.selection.connectionId, this.selection.directory);
      if (this.selection.repository && selected.team.repository !== this.selection.repository) throw new WorkspaceError("TEAM_CHANGED", "团队仓库已改变，请重新选择。");
      return { ...selected, project: null };
    }
    const context = await this.workspace.currentTeam(directory, projectId);
    if (this.selection && (context.project?.id !== this.selection.projectId || !sameOptionalLocalPath(context.project?.root, this.selection.root)
      || this.selection.repository !== undefined && context.team.repository !== this.selection.repository)) {
      throw new WorkspaceError("TEAM_CHANGED", "选中的项目或资产来源已改变，请刷新后重新选择。");
    }
    return context;
  }

  private async commitForTeam<T>(directory: string, expected: Context, action: (assertOwned: () => void) => T | Promise<T>): Promise<T> {
    // Use the config writer's lock only for the final check and commit, so disabling
    // a team can proceed while a network operation is still in flight.
    return withAssetLock(path.dirname(this.workspace.store.filePath), ".config.lock", async (assertOwned) => {
      const current = await this.currentTeam(directory, expected.project?.id);
      if (JSON.stringify(current) !== JSON.stringify(expected)) throw new WorkspaceError("TEAM_CHANGED", "项目或团队配置已改变，本次操作取消，请重新选择。");
      assertOwned();
      return action(assertOwned);
    });
  }

  /**
   * Lists recent team-repository commits and the people who made them. Read-only:
   * nothing is cached and access rights stay with the Git host. Members are the
   * commit authors seen in this window, not the repository's permission list.
   */
  async activity(teamId: string, signal?: AbortSignal): Promise<TeamActivity> {
    const context = await this.workspace.teamContext(teamId, undefined, undefined, false);
    await fs.mkdir(this.cacheDirectory, { recursive: true });
    const scratch = await fs.mkdtemp(path.join(this.cacheDirectory, ".activity-"));
    try {
      const entries = await this.source.activity(context.team.repository, scratch, context.team.transport ?? "https", signal);
      const members = new Map<string, TeamActivity["members"][number]>();
      for (const entry of entries) {
        const key = entry.email.toLowerCase(), member = members.get(key);
        if (member) member.commits++;
        else members.set(key, { name: entry.author, email: entry.email, commits: 1, lastActive: entry.time });
      }
      return { repository: context.team.repository, entries, members: [...members.values()], limited: entries.length >= MAX_ACTIVITY };
    } finally { await fs.rm(scratch, { recursive: true, force: true }); }
  }

  async sync(directory: string, projectId?: string, transport: AssetTransport = "https", signal?: AbortSignal) {
    const context = await this.currentTeam(directory, projectId);
    if (!["https", "ssh"].includes(transport)) throw new WorkspaceError("INVALID_ARGUMENTS", "传输方式只能是 https 或 ssh。");
    return withAssetLock(this.cacheDirectory, `.${context.team.id}.lock`, async (assertOwned) => {
      const scratch = await fs.mkdtemp(path.join(this.cacheDirectory, ".download-"));
      const temporary = path.join(this.cacheDirectory, `.snapshot-${randomUUID()}.tmp`);
      try {
        try { if ((await this.readLocal(context)).length) await this.pruneLocal(context, await this.snapshot(context)); }
        catch (error) { if (!(error instanceof WorkspaceError) || error.code !== "ASSETS_NOT_SYNCED") throw error; }
        const snapshot = await this.source.load(context.team.repository, scratch, transport, signal);
        const handle = await fs.open(temporary, "wx", 0o600);
        try { await handle.writeFile(JSON.stringify(snapshot)); await handle.sync(); } finally { await handle.close(); }
        return await this.commitForTeam(directory, context, async () => {
          if (signal?.aborted) throw new WorkspaceError("CANCELLED", "同步已取消，已有缓存保留。");
          assertOwned();
          renameSync(temporary, path.join(this.cacheDirectory, `${context.team.id}.json`));
          await this.pruneLocal(context, snapshot);
          return { teamId: context.team.id, repository: snapshot.repository, commit: snapshot.commit, skills: snapshot.skills.length };
        });
      } finally {
        try { await fs.rm(temporary, { force: true }); }
        finally { await fs.rm(scratch, { recursive: true, force: true }); }
      }
    });
  }

  /**
   * Fetches and distributes team assets. Script-bearing Skills and MCP servers
   * whose exact content this member has not trusted stop the Pull with
   * TRUST_REQUIRED before any directory is touched; the caller retries with a
   * decision covering every listed key. Approvals persist locally per team.
   */
  async pull(directory: string, projectId?: string, transport?: AssetTransport, signal?: AbortSignal, decision?: TrustDecision): Promise<TeamPullReport> {
    const context = await this.currentTeam(directory, projectId);
    const config = (await this.workspace.store.read())!;
    const connections = this.workspace.directoryConnections(config).filter((entry) => entry.teamId === context.team.id);
    if (connections.length > 32) throw new WorkspaceError("TOO_MANY_DIRECTORIES", "一次同步最多处理 32 个工作目录，请先整理连接列表。");
    const operationDirectory = path.join(path.dirname(this.workspace.store.filePath), "pulls", context.team.id);
    return withAssetLock(operationDirectory, ".pull.lock", async (assertPullOwned) => {
      const fetched = await this.sync(directory, projectId, transport ?? context.team.transport ?? "https", signal);
      const snapshot = await this.snapshot(context);
      if (snapshot.commit !== fetched.commit) throw new WorkspaceError("SNAPSHOT_CHANGED", "同步版本已被其他进程更新，请重新同步。");
      const trust = new TeamTrustStore(path.dirname(this.workspace.store.filePath), context.team.id, context.team.repository);
      const known = await trust.read(), items = trustItems(snapshot);
      const pending = items.filter((item) => !known.trusted.has(item.key) && !known.declined.has(item.key));
      const trusted = new Set(decision?.trusted ?? []), declined = new Set(decision?.skipped ?? []);
      if (pending.some((item) => !trusted.has(item.key) && !declined.has(item.key))) throw new WorkspaceError("TRUST_REQUIRED", "团队资源中有会在本机运行程序或连接服务的 Skill 与 MCP，请逐项确认是否信任后再同步。", { commit: snapshot.commit, items: pending });
      assertPullOwned();
      const newlyDeclined = pending.filter((item) => declined.has(item.key)).map((item) => item.key);
      await trust.record(pending.filter((item) => trusted.has(item.key) && !declined.has(item.key)).map((item) => item.key), newlyDeclined);
      const skipped = items.filter((item) => known.declined.has(item.key) || newlyDeclined.includes(item.key));
      const report = await distributeTeamAssets(this.workspace, context.team, connections, snapshot, signal, {
        skills: new Set(skipped.filter((item) => item.kind === "skill").map((item) => item.id)),
        mcpServers: new Set(skipped.filter((item) => item.kind === "mcp").map((item) => item.id)),
      });
      const file = path.join(operationDirectory, "latest.json"), temporary = path.join(operationDirectory, `.report-${randomUUID()}.tmp`);
      try {
        const handle = await fs.open(temporary, "wx", 0o600);
        try { await handle.writeFile(JSON.stringify(report)); await handle.sync(); } finally { await handle.close(); }
        assertPullOwned(); await fs.rename(temporary, file);
      } catch { throw new WorkspaceError("PULL_STATUS_NOT_SAVED", "文件同步已执行，但结果未能保存。请检查目录与备份，重试会重新核对已有文件。"); }
      finally { await fs.rm(temporary, { force: true }); }
      return report;
    });
  }

  /** Forgets every trust decision for the team so the next Pull asks again. */
  async resetTrust(teamId: string): Promise<void> {
    const context = await this.workspace.teamContext(teamId, undefined, undefined, false);
    await withAssetLock(path.join(path.dirname(this.workspace.store.filePath), "pulls", context.team.id), ".pull.lock", () => new TeamTrustStore(path.dirname(this.workspace.store.filePath), context.team.id, context.team.repository).reset());
  }

  async pullStatus(teamId: string): Promise<TeamPullReport | null> {
    const context = await this.workspace.teamContext(teamId, undefined, undefined, false);
    try {
      const value = validatePullReport(await readBoundedJson(path.join(path.dirname(this.workspace.store.filePath), "pulls", teamId, "latest.json"), MAX_PULL_REPORT_BYTES));
      return value.repository === context.team.repository ? value : null;
    } catch (error) { if (hasErrorCode(error, "ENOENT")) return null; throw new WorkspaceError("INVALID_PULL_STATUS", "上次同步结果无法读取，请重新同步以核对状态。"); }
  }

  private async snapshot(context: Context, working = false): Promise<AssetSnapshot> {
    let value: unknown;
    try { value = await readBoundedJson(path.join(this.cacheDirectory, `${context.team.id}.json`), MAX_SNAPSHOT_BYTES); }
    catch (error) {
      if (hasErrorCode(error, "ENOENT")) throw new WorkspaceError("ASSETS_NOT_SYNCED", "此团队还没有资产缓存，请先运行 agentrecall team sync。");
      throw error;
    }
    const baseline = validateSnapshot(value, context.team.repository);
    return working ? this.applyLocal(baseline, await this.readLocal(context)) : baseline;
  }

  private async readLocal(context: Context) {
    const schema = z.strictObject({ schemaVersion: z.literal(1), repository: z.literal(context.team.repository), entries: z.array(z.strictObject({ change: assetChangeSchema, before: z.unknown() })).max(64) });
    try {
      const parsed = schema.parse(await readBoundedJson(path.join(this.cacheDirectory, `${context.team.id}.working.json`), MAX_SNAPSHOT_BYTES));
      return parsed.entries.map(entry => {
        if (entry.change.kind === "batch") throw new WorkspaceError("INVALID_ASSET", "本地资源格式无效，请恢复备份。");
        return { change: entry.change, before: entry.before };
      });
    } catch (error) { if (hasErrorCode(error, "ENOENT")) return []; throw error; }
  }

  private previous(snapshot: AssetSnapshot, change: Exclude<AssetChange, { kind: "batch" }>): unknown {
    switch (change.kind) {
      case "organization": return ("organization" in snapshot ? snapshot.organization.find(item => item.id === change.value.id) : null) ?? null;
      case "agentRoles": return ("agentRoles" in snapshot ? snapshot.agentRoles.find(item => item.id === change.value.id) : null) ?? null;
      case "outcomes": return ("outcomes" in snapshot ? snapshot.outcomes.find(item => item.id === change.value.id) : null) ?? null;
      case "skills": return snapshot.skills.find(item => item.id === change.value.id) ?? null;
      case "documents": return ("documents" in snapshot ? snapshot.documents.find(item => item.id === change.value.id) : null) ?? null;
      case "instructions": return ("instructions" in snapshot ? snapshot.instructions.find(item => item.id === change.value.id) : null) ?? null;
      case "mcp": return ("instructions" in snapshot ? snapshot.mcpServers.find(item => item.id === change.value.id) : null) ?? null;
      case "environment": return ("instructions" in snapshot ? snapshot.environment.find(item => item.name.toUpperCase() === change.value.name.toUpperCase()) : null) ?? null;
    }
  }

  private applyLocal(baseline: AssetSnapshot, entries: Awaited<ReturnType<TeamAssetService["readLocal"]>>): AssetSnapshot {
    if (!entries.length) return baseline;
    const next = { ...structuredClone(baseline), schemaVersion: 6 as const,
      organization: "organization" in baseline ? structuredClone(baseline.organization) : [],
      agentRoles: "agentRoles" in baseline ? structuredClone(baseline.agentRoles) : [],
      outcomes: "outcomes" in baseline ? structuredClone(baseline.outcomes) : [],
      workConfigs: "workConfigs" in baseline ? structuredClone(baseline.workConfigs) : [],
      documents: "documents" in baseline ? structuredClone(baseline.documents) : [],
      instructions: "instructions" in baseline ? structuredClone(baseline.instructions) : [],
      mcpServers: "instructions" in baseline ? structuredClone(baseline.mcpServers) : [],
      environment: "instructions" in baseline ? structuredClone(baseline.environment) : [],
    };
    for (const { change } of entries) {
      const value = change.value;
      switch (change.kind) {
        case "organization": next.organization = [...next.organization.filter(item => item.id !== change.value.id), change.value]; break;
        case "agentRoles": next.agentRoles = [...next.agentRoles.filter(item => item.id !== change.value.id), { ...change.value, path: next.agentRoles.find(item => item.id === change.value.id)?.path ?? `agents/${change.value.id}.md`, digest: createHash("sha256").update(change.value.content).digest("hex") }]; break;
        case "outcomes": next.outcomes = [...next.outcomes.filter(item => item.id !== change.value.id), { ...change.value, path: next.outcomes.find(item => item.id === change.value.id)?.path ?? `outcomes/${change.value.id}.md`, digest: createHash("sha256").update(change.value.content).digest("hex") }]; break;
        case "skills": next.skills = [...next.skills.filter(item => item.id !== change.value.id), skillFromFiles(change.value.id, change.value.files)]; break;
        case "documents": next.documents = [...next.documents.filter(item => item.id !== change.value.id), { ...change.value, path: next.documents.find(item => item.id === change.value.id)?.path ?? `docs/${change.value.id}.md`, digest: createHash("sha256").update(change.value.content).digest("hex") }]; break;
        case "instructions": next.instructions = [...next.instructions.filter(item => item.id !== change.value.id), { ...change.value, path: next.instructions.find(item => item.id === change.value.id)?.path ?? `rules/${change.value.id}.md`, digest: createHash("sha256").update(change.value.content).digest("hex") }]; break;
        case "mcp": next.mcpServers = [...next.mcpServers.filter(item => item.id !== change.value.id), change.value]; break;
        case "environment": next.environment = [...next.environment.filter(item => item.name.toUpperCase() !== value.name.toUpperCase()), change.value]; break;
      }
    }
    const { organization: _organization, agentRoles: _agentRoles, outcomes: _outcomes, ...legacySnapshot } = next;
    const uses = (field: "organization" | "agentRoles" | "outcomes") => field in baseline || entries.some(entry => entry.change.kind === field);
    return validateSnapshot(uses("agentRoles") || uses("outcomes") ? next : uses("organization") ? { ...legacySnapshot, schemaVersion: 5, organization: next.organization } : { ...legacySnapshot, schemaVersion: 4 }, baseline.repository);
  }

  private async pruneLocal(context: Context, baseline: AssetSnapshot) {
    const entries = await this.readLocal(context);
    const remaining = entries.filter(entry => inspectAssetChange(baseline, entry.change).status !== "unchanged");
    if (remaining.length === entries.length) return;
    const temporary = path.join(this.cacheDirectory, `.working-${randomUUID()}.tmp`);
    try {
      const handle = await fs.open(temporary, "wx", 0o600);
      try { await handle.writeFile(JSON.stringify({ schemaVersion: 1, repository: context.team.repository, entries: remaining })); await handle.sync(); } finally { await handle.close(); }
      renameSync(temporary, path.join(this.cacheDirectory, `${context.team.id}.working.json`));
    } finally { await fs.rm(temporary, { force: true }); }
  }

  /** Save bytes in the local team workspace. Pull replaces only the baseline. */
  async stage(directory: string, inputs: Array<Exclude<AssetChange, { kind: "batch" }>>, signal?: AbortSignal) {
    const context = await this.currentTeam(directory);
    return withAssetLock(this.cacheDirectory, `.${context.team.id}.lock`, async assertOwned => {
      const baseline = await this.snapshot(context), entries = await this.readLocal(context);
      for (const input of inputs) {
        const change = assetChangeSchema.parse(input);
        if (change.kind === "batch") throw new WorkspaceError("INVALID_ARGUMENTS", "请选择单项资源。");
        assertNoPlaintextSecrets([change]);
        if (change.kind === "environment") {
          const names = [
            ...("instructions" in baseline ? baseline.environment.map(item => item.name) : []),
            ...entries.flatMap(entry => entry.change.kind === "environment" ? [entry.change.value.name] : []),
          ];
          if (names.some(name => name.toUpperCase() === change.value.name.toUpperCase() && name !== change.value.name)) throw new WorkspaceError("CONFIGURATION_EXISTS", "已有名称仅大小写不同的变量，请使用原名称编辑。");
        }
        const key = localAssetKey(change);
        const index = entries.findIndex(entry => localAssetKey(entry.change) === key);
        const before = this.previous(baseline, change);
        if (index >= 0) entries.splice(index, 1);
        if (inspectAssetChange(baseline, change).status !== "unchanged") entries.push({ change, before });
      }
      this.applyLocal(baseline, entries);
      const data = JSON.stringify({ schemaVersion: 1, repository: context.team.repository, entries });
      if (entries.length > 64 || Buffer.byteLength(data) > MAX_SNAPSHOT_BYTES) throw new WorkspaceError("ASSETS_TOO_LARGE", "本地待上传资源超过容量，请先上传部分内容。");
      const temporary = path.join(this.cacheDirectory, `.working-${randomUUID()}.tmp`);
      try {
        const handle = await fs.open(temporary, "wx", 0o600);
        try { await handle.writeFile(data); await handle.sync(); } finally { await handle.close(); }
        await this.commitForTeam(directory, context, () => {
          if (signal?.aborted) throw new WorkspaceError("CANCELLED", "保存已取消。");
          assertOwned(); renameSync(temporary, path.join(this.cacheDirectory, `${context.team.id}.working.json`));
        });
      } finally { await fs.rm(temporary, { force: true }); }
    });
  }

  async localChanges(directory: string) {
    const context = await this.currentTeam(directory), baseline = await this.snapshot(context);
    return (await this.readLocal(context)).flatMap(entry => {
      const diff = inspectAssetChange(baseline, entry.change);
      if (diff.status === "unchanged") return [];
      const change = { ...entry.change, operation: diff.status === "added" ? "create" as const : "update" as const };
      return [{ change, key: diff.key, name: diff.name, status: diff.status, conflict: !isDeepStrictEqual(entry.before, this.previous(baseline, entry.change)) }];
    });
  }

  /** Removes selected staged local asset edits while keeping the remaining workspace valid. */
  async unstage(directory: string, keys: string[], signal?: AbortSignal) {
    const keySet = new Set(keys);
    const context = await this.currentTeam(directory);
    return withAssetLock(this.cacheDirectory, `.${context.team.id}.lock`, async assertOwned => {
      const baseline = await this.snapshot(context);
      const entries = await this.readLocal(context);
      const remaining = entries.filter(entry => !keySet.has(localAssetKey(entry.change)));
      if (remaining.length === entries.length) return;
      // Validate before writing so dropping a Skill/MCP referenced by another staged role fails loudly.
      this.applyLocal(baseline, remaining);
      const targetPath = path.join(this.cacheDirectory, `${context.team.id}.working.json`);
      if (remaining.length === 0) {
        await this.commitForTeam(directory, context, () => {
          if (signal?.aborted) throw new WorkspaceError("CANCELLED", "操作已取消。");
          assertOwned();
          rmSync(targetPath, { force: true });
        });
        return;
      }
      const data = JSON.stringify({ schemaVersion: 1, repository: context.team.repository, entries: remaining });
      const temporary = path.join(this.cacheDirectory, `.working-${randomUUID()}.tmp`);
      try {
        const handle = await fs.open(temporary, "wx", 0o600);
        try { await handle.writeFile(data); await handle.sync(); } finally { await handle.close(); }
        await this.commitForTeam(directory, context, () => {
          if (signal?.aborted) throw new WorkspaceError("CANCELLED", "操作已取消。");
          assertOwned();
          renameSync(temporary, targetPath);
        });
      } finally { await fs.rm(temporary, { force: true }); }
    });
  }

  async list(directory: string, projectId?: string) {
    const context = await this.currentTeam(directory, projectId);
    const snapshot = await this.snapshot(context, true);
    return this.commitForTeam(directory, context, () => ({
      teamId: context.team.id, repository: snapshot.repository, commit: snapshot.commit,
      skills: snapshot.skills.map((skill) => ({ id: skill.id, description: skill.description, files: skill.files.length, digest: skill.digest })),
      workConfigs: "workConfigs" in snapshot ? snapshot.workConfigs : [],
      organization: "organization" in snapshot ? snapshot.organization : [],
      agentRoles: "agentRoles" in snapshot ? snapshot.agentRoles : [],
      outcomes: "outcomes" in snapshot ? snapshot.outcomes : [],
      configuration: "instructions" in snapshot ? { instructions: snapshot.instructions, mcpServers: snapshot.mcpServers, environment: snapshot.environment } : { instructions: [], mcpServers: [], environment: [] },
      documents: "documents" in snapshot ? snapshot.documents.map(({ content: _content, ...document }) => document) : [],
    }));
  }

  /** Read the same local working copy shown in Team Space; never fetch or install. */
  async resourceEntries(directory: string) {
    const context = await this.currentTeam(directory);
    const snapshot = await this.snapshot(context, true);
    const entries = [
      ...snapshot.skills.map(skill => ({ id: skill.id, type: "skill" as const, title: skill.id, description: skill.description,
        content: Buffer.from(skill.files.find(file => file.path === "SKILL.md")!.content, "base64").toString("utf8") })),
      ...("documents" in snapshot ? snapshot.documents.map(doc => ({ id: doc.id, type: "document" as const, title: doc.name, description: "", content: doc.content })) : []),
      ...("instructions" in snapshot ? snapshot.instructions.map(doc => ({ id: doc.id, type: "instruction" as const, title: doc.name, description: "", content: doc.content })) : []),
    ];
    return this.commitForTeam(directory, context, () => entries);
  }

  async inspectConfiguration(directory: string, expectedRevision: string, input: Exclude<AssetChange, { kind: "batch" }>, signal?: AbortSignal) {
    if (Buffer.byteLength(JSON.stringify(input)) > MAX_CONFIGURATION_PREVIEW_BYTES) throw new WorkspaceError("ASSETS_TOO_LARGE", "本地资源过大，请减少内容。");
    const change = assetChangeSchema.parse(input);
    if (change.kind === "batch") throw new WorkspaceError("INVALID_ARGUMENTS", "请选择单个资源查看差异。");
    const context = await this.currentTeam(directory), snapshot = await this.snapshot(context);
    if (snapshot.commit !== expectedRevision) throw new WorkspaceError("ASSET_REVISION_CHANGED", "团队缓存已更新，请重新打开 Push。");
    if (signal?.aborted) throw new WorkspaceError("CANCELLED", "读取已取消。");
    const item = inspectAssetChange(snapshot, change);
    return this.commitForTeam(directory, context, () => {
      if (signal?.aborted) throw new WorkspaceError("CANCELLED", "读取已取消。");
      return item;
    });
  }

  private async withPreparedConfiguration<T>(context: Context, expectedRevision: string, input: unknown, signal: AbortSignal | undefined, operation: (prepared: Awaited<ReturnType<GitAssetSource["prepareConfiguration"]>>) => Promise<T>): Promise<T> {
    if (Buffer.byteLength(JSON.stringify(input) ?? "") > MAX_CONFIGURATION_PREVIEW_BYTES) throw new WorkspaceError("ASSETS_TOO_LARGE", "完整推送内容超过 4 MiB，请减少选择。");
    const change = z.union([assetChangeSchema, reviewRulesChangeSchema]).safeParse(input);
    if (!change.success || !assetRevision.safeParse(expectedRevision).success) throw new WorkspaceError("INVALID_CONFIGURATION_CHANGE", "填写的资源格式无效，请检查名称、适用客户端、连接信息和变量引用；指令正文最多 1 MiB。");
    if (signal?.aborted) throw new WorkspaceError("CANCELLED", "操作已取消。");
    const staging = path.join(path.dirname(this.workspace.store.filePath), "configuration-edits");
    await fs.mkdir(staging, { recursive: true, mode: 0o700 });
    const scratch = await fs.mkdtemp(path.join(staging, ".edit-"));
    let prepared: Awaited<ReturnType<GitAssetSource["prepareConfiguration"]>> | undefined;
    let failure: unknown;
    try {
      prepared = await this.source.prepareConfiguration(context.team.repository, scratch, context.team.transport ?? "https", change.data, expectedRevision, signal);
      return await operation(prepared);
    } catch (error) { failure = error; throw error; }
    finally {
      try { await fs.rm(scratch, { recursive: true, force: true }); }
      catch {
        throw new WorkspaceError("CONFIGURATION_CLEANUP_REQUIRED", prepared?.published
          ? "资源已发布，但临时文件未能清理。请先同步查看结果，不要重复发布。"
          : failure instanceof WorkspaceError && failure.code === "ASSET_PUBLISH_UNCONFIRMED"
            ? "发布结果尚未确认，且临时文件清理失败。请先同步检查远端结果。"
            : "操作已停止，但临时文件未能清理。请检查目录权限后重试。",
        { repository: context.team.repository, published: prepared?.published === true, commit: prepared?.snapshot.commit, temporary: scratch });
      }
    }
  }

  /** Reads the team's review rules from the repository's default branch, not from the local cache. */
  async reviewRules(directory: string, projectId?: string, signal?: AbortSignal) {
    const context = await this.currentTeam(directory, projectId);
    const staging = path.join(path.dirname(this.workspace.store.filePath), "configuration-edits");
    await fs.mkdir(staging, { recursive: true, mode: 0o700 });
    const scratch = await fs.mkdtemp(path.join(staging, ".rules-"));
    try { return await this.source.readReviewRules(context.team.repository, scratch, context.team.transport ?? "https", signal); }
    finally { await fs.rm(scratch, { recursive: true, force: true }); }
  }

  async previewConfiguration(directory: string, expectedRevision: string, change: AssetChange | ReviewRulesChange, projectId?: string, signal?: AbortSignal): Promise<ConfigurationPreview> {
    const context = await this.currentTeam(directory, projectId);
    return this.withPreparedConfiguration(context, expectedRevision, change, signal, async (prepared) => this.commitForTeam(directory, context, () => {
      if (signal?.aborted) throw new WorkspaceError("CANCELLED", "预览已取消。");
      return prepared.preview;
    }));
  }

  async publishConfiguration(directory: string, preview: ConfigurationPreview, change: AssetChange | ReviewRulesChange, projectId?: string, signal?: AbortSignal) {
    const context = await this.currentTeam(directory, projectId);
    if (preview.repository !== context.team.repository) throw new WorkspaceError("TEAM_CHANGED", "团队仓库已改变，请重新预览。");
    return withAssetLock(this.cacheDirectory, `.${context.team.id}.lock`, async (assertOwned) => this.withPreparedConfiguration(context, preview.revision, change, signal, async (prepared) => {
      if (JSON.stringify(prepared.preview) !== JSON.stringify(preview)) throw new WorkspaceError("CONFIGURATION_PREVIEW_CHANGED", "待发布内容与预览不一致，请重新预览。");
      return this.commitForTeam(directory, context, async (assertConfigOwned) => {
        const commit = await prepared.publish(() => { assertOwned(); assertConfigOwned(); });
        const review = prepared.preview.review;
        // A review branch leaves the default branch untouched: the team cache and
        // the local working copy stay as they are until the pull request merges.
        if (review) {
          const title = `Update team ${preview.kind === "batch" ? "resources" : preview.kind}: ${preview.name}`;
          const body = `Submitted from AgentRecall. Review rules ask ${review.owners.join(" ")} to approve this change.`;
          return { repository: context.team.repository, commit, cacheUpdated: false, cleanupRequired: false,
            review: { ...review, base: preview.branch, url: `${context.team.repository}/compare/${preview.branch}...${review.branch}?expand=1&title=${encodeURIComponent(title)}&body=${encodeURIComponent(body)}` } };
        }
        const temporary = path.join(this.cacheDirectory, `.published-${randomUUID()}.tmp`);
        let cacheUpdated = false;
        try {
          const handle = await fs.open(temporary, "wx", 0o600);
          try { await handle.writeFile(JSON.stringify(prepared.snapshot)); await handle.sync(); } finally { await handle.close(); }
          renameSync(temporary, path.join(this.cacheDirectory, `${context.team.id}.json`));
          await this.pruneLocal(context, prepared.snapshot);
          cacheUpdated = true;
        } catch {
          // The Git push already committed. A local cache error must not invite
          // the user to publish the same edit again; a normal sync rebuilds it.
        } finally {
          try { await fs.rm(temporary, { force: true }); }
          catch { cacheUpdated = false; /* The published resource is durable; a leftover cache temp needs local cleanup. */ }
        }
        return { repository: context.team.repository, commit, cacheUpdated, cleanupRequired: false };
      });
    }));
  }

  async previewDocument(directory: string, id: string, projectId?: string) {
    const context = await this.currentTeam(directory, projectId);
    const snapshot = await this.snapshot(context, true);
    const document = "documents" in snapshot ? snapshot.documents.find((item) => item.id === id) : undefined;
    if (!document) throw new WorkspaceError("DOCUMENT_NOT_FOUND", "当前团队没有这份文档，请同步后重试。");
    const root = context.project?.root || this.selection?.directory ? await this.projectRoot(directory, context.project?.id) : null;
    const destination = root ? path.join(root, ...document.target.split("/")) : null;
    const local = root ? await this.localDocument(root, document.target) : null;
    return this.commitForTeam(directory, context, () => ({ ...document, repository: snapshot.repository, commit: snapshot.commit, destination,
      local, status: !root ? "unselected" as const : local === null ? "new" as const : local === document.content ? "existing" as const : "conflict" as const }));
  }

  private async localDocument(root: string, target: string): Promise<string | null> {
    let current = root;
    const parts = target.split("/");
    for (let index = 0; index < parts.length; index++) {
      current = path.join(current, parts[index]!);
      let stat;
      try { stat = await fs.lstat(current); } catch (error) { if (hasErrorCode(error, "ENOENT")) return null; throw error; }
      if (stat.isSymbolicLink() || (index < parts.length - 1 ? !stat.isDirectory() : !stat.isFile())) throw new WorkspaceError("DOCUMENT_CONFLICT", "文档路径包含链接或非普通文件，已停止应用。");
    }
    const handle = await fs.open(current, "r");
    try {
      const buffer = Buffer.alloc(1024 * 1024 + 1); let length = 0;
      while (length < buffer.length) { const result = await handle.read(buffer, length, buffer.length - length, null); if (!result.bytesRead) break; length += result.bytesRead; }
      if (length > 1024 * 1024) throw new WorkspaceError("DOCUMENT_CONFLICT", "本地文档超过 1 MiB，请在编辑器中手动比较。");
      try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, length)); }
      catch { throw new WorkspaceError("DOCUMENT_CONFLICT", "本地文件不是 UTF-8 文本，已停止应用。"); }
    } finally { await handle.close(); }
  }

  async installDocument(directory: string, id: string, commit: string, projectId?: string) {
    const context = await this.currentTeam(directory, projectId);
    const root = await this.projectRoot(directory, context.project?.id);
    return withAssetLock(root, ".agentrecall-document.lock", async (assertOwned) => {
      const snapshot = await this.snapshot(context, true);
      if (snapshot.commit !== commit) throw new WorkspaceError("SNAPSHOT_CHANGED", "文档版本已改变，请重新预览。");
      const document = "documents" in snapshot ? snapshot.documents.find((item) => item.id === id) : undefined;
      if (!document) throw new WorkspaceError("DOCUMENT_NOT_FOUND", "找不到指定文档。");
      return this.commitForTeam(directory, context, async () => {
        assertOwned();
        const local = await this.localDocument(root, document.target);
        if (local === document.content) return { status: "existing" as const };
        if (local !== null) throw new WorkspaceError("DOCUMENT_CONFLICT", "本地已有不同内容，请先手动合并；不会覆盖原文件。");
        const destination = path.join(root, ...document.target.split("/"));
        await fs.mkdir(path.dirname(destination), { recursive: true });
        await this.localDocument(root, document.target);
        assertOwned();
        const temporary = path.join(root, `.agentrecall-document-${randomUUID()}.tmp`);
        try {
          const handle = await fs.open(temporary, "wx", 0o600);
          try { await handle.writeFile(document.content); await handle.sync(); } finally { await handle.close(); }
          await this.localDocument(root, document.target);
          assertOwned();
          try { await fs.link(temporary, destination); }
          catch (error) { if (hasErrorCode(error, "EEXIST")) throw new WorkspaceError("DOCUMENT_CONFLICT", "目标文件刚刚被创建，请重新预览。"); throw error; }
        } finally { await fs.rm(temporary, { force: true }); }
        return { status: "installed" as const, digest: createHash("sha256").update(document.content).digest("hex") };
      });
    });
  }

  private findWorkConfig(snapshot: AssetSnapshot, id: string): WorkConfig {
    const config = "workConfigs" in snapshot ? snapshot.workConfigs.find((item) => item.id === id) : undefined;
    if (!config) throw new WorkspaceError("WORK_CONFIG_NOT_FOUND", "当前团队中找不到这个工作配置；请确认资产仓库使用 schemaVersion 2 并先运行 work-config list。");
    return config;
  }

  async listWorkConfigs(directory: string, projectId?: string) {
    const context = await this.currentTeam(directory, projectId);
    const snapshot = await this.snapshot(context);
    return this.commitForTeam(directory, context, () => ({
      teamId: context.team.id, repository: snapshot.repository, commit: snapshot.commit,
      workConfigs: "workConfigs" in snapshot ? snapshot.workConfigs : [],
      organization: "organization" in snapshot ? snapshot.organization : [],
      configuration: "instructions" in snapshot ? { instructions: snapshot.instructions, mcpServers: snapshot.mcpServers, environment: snapshot.environment } : { instructions: [], mcpServers: [], environment: [] },
    }));
  }

  async previewWorkConfig(directory: string, id: string, projectId?: string, target?: ProjectSkillTarget) {
    const context = await this.currentTeam(directory, projectId);
    if (target && context.directory && !context.directory.targets.includes(target)) throw new WorkspaceError("CLIENT_DISABLED", "此工作目录尚未启用该客户端。");
    const snapshot = await this.snapshot(context);
    const config = this.findWorkConfig(snapshot, id);
    const root = target && (context.project?.root || this.selection?.directory) ? await this.projectRoot(directory, context.project?.id) : undefined;
    const preview = () => {
      const skills = config.skills.map((id) => snapshot.skills.find((skill) => skill.id === id)!);
      let configurationConflict: string | null = null;
      let installedRevision: string | null = null;
      if (root && target) {
        const records = new ProjectWorkConfigs(root);
        installedRevision = records.state.configs.find((item) => item.id === id && item.target === target)?.revision ?? null;
        try { records.prepareInstall(config, snapshot.repository, snapshot.commit, target, skills); }
        catch (error) { if (!(error instanceof WorkspaceError)) throw error; configurationConflict = error.message; }
      }
      return {
        teamId: context.team.id, repository: snapshot.repository, commit: snapshot.commit,
        id: config.id, name: config.name, description: config.description, target: target ?? null, installedRevision, configurationConflict,
        skills: skills.map((skill) => ({
          id: skill.id, description: skill.description, files: skill.files.length, digest: skill.digest,
          ...(root && target ? previewSkillInstall(root, skill, snapshot.repository, target)
            : { destination: null, status: "unselected" as const, installedRevision: null, reason: null }),
        })),
      };
    };
    if (!root) return this.commitForTeam(directory, context, preview);
    return withAssetLock(root, ".agentrecall-skill-install.lock", async (assertOwned) => this.commitForTeam(root, context, () => {
      assertOwned();
      return preview();
    }));
  }

  async installWorkConfig(directory: string, id: string, target: ProjectSkillTarget, commit: string, projectId?: string) {
    const context = await this.currentTeam(directory, projectId);
    if (target && context.directory && !context.directory.targets.includes(target)) throw new WorkspaceError("CLIENT_DISABLED", "此工作目录尚未启用该客户端。");
    const root = await this.projectRoot(directory, context.project?.id);
    return withAssetLock(root, ".agentrecall-skill-install.lock", async (assertOwned) => {
      const snapshot = await this.snapshot(context);
      if (snapshot.commit !== commit) throw new WorkspaceError("SNAPSHOT_CHANGED", "资产版本与预览不一致，请重新预览并使用返回的 --revision。");
      const config = this.findWorkConfig(snapshot, id);
      const skills = config.skills.map((skillId) => snapshot.skills.find((skill) => skill.id === skillId)!);
      const recordInstallation = new ProjectWorkConfigs(root).prepareInstall(config, snapshot.repository, snapshot.commit, target, skills);
      const installed = await installProjectSkills(root, skills, snapshot.repository, snapshot.commit, target,
        (publish) => this.commitForTeam(root, context, (assertConfigOwned) => publish(() => { assertOwned(); assertConfigOwned(); })), recordInstallation);
      return { workConfigId: config.id, name: config.name, path: root, commit, skills: installed };
    });
  }

  async installedWorkConfigs(directory: string, projectId?: string) {
    if (this.selection && "teamId" in this.selection && !this.selection.connectionId) return [];
    if (!this.selection || !("teamId" in this.selection)) {
      const status = await this.workspace.status(directory, projectId);
      if (status.project?.root === null && !this.selection?.directory) return [];
    }
    const root = await this.projectRoot(directory, projectId);
    return withAssetLock(root, ".agentrecall-skill-install.lock", async (assertOwned) => {
      assertOwned();
      return new ProjectWorkConfigs(root).state.configs;
    });
  }

  async diffWorkConfig(directory: string, id: string, target: ProjectSkillTarget, projectId?: string) {
    const context = await this.currentTeam(directory, projectId);
    if (target && context.directory && !context.directory.targets.includes(target)) throw new WorkspaceError("CLIENT_DISABLED", "此工作目录尚未启用该客户端。");
    const root = await this.projectRoot(directory, context.project?.id);
    return withAssetLock(root, ".agentrecall-skill-install.lock", async (assertOwned) => {
      const snapshot = await this.snapshot(context);
      const config = this.findWorkConfig(snapshot, id);
      const skills = config.skills.map((id) => snapshot.skills.find((skill) => skill.id === id)!);
      return this.commitForTeam(root, context, (assertConfigOwned) => new ProjectWorkConfigs(root).planUpdate(config, snapshot.repository, snapshot.commit, target, skills, () => { assertOwned(); assertConfigOwned(); }));
    });
  }

  async updateWorkConfig(directory: string, id: string, target: ProjectSkillTarget, fromRevision: string, commit: string, projectId?: string) {
    const context = await this.currentTeam(directory, projectId);
    if (target && context.directory && !context.directory.targets.includes(target)) throw new WorkspaceError("CLIENT_DISABLED", "此工作目录尚未启用该客户端。");
    const root = await this.projectRoot(directory, context.project?.id);
    return withAssetLock(root, ".agentrecall-skill-install.lock", async (assertOwned) => {
      const snapshot = await this.snapshot(context);
      if (snapshot.commit !== commit) throw new WorkspaceError("SNAPSHOT_CHANGED", "缓存与选定的新版本不同，请重新查看 work-config diff。");
      const config = this.findWorkConfig(snapshot, id);
      const skills = config.skills.map((id) => snapshot.skills.find((skill) => skill.id === id)!);
      return new ProjectWorkConfigs(root).update(config, snapshot.repository, snapshot.commit, target, skills, fromRevision, assertOwned,
        (publish) => this.commitForTeam(root, context, (assertConfigOwned) => publish(() => { assertOwned(); assertConfigOwned(); })));
    });
  }

  async workConfigStatus(directory: string, id: string, target: ProjectSkillTarget, projectId?: string) {
    const root = await this.projectRoot(directory, projectId);
    return withAssetLock(root, ".agentrecall-skill-install.lock", async (assertOwned) => {
      assertOwned();
      return new ProjectWorkConfigs(root).status(id, target);
    });
  }

  async uninstallWorkConfig(directory: string, id: string, target: ProjectSkillTarget, commit: string, projectId?: string) {
    const root = await this.projectRoot(directory, projectId);
    return withAssetLock(root, ".agentrecall-skill-install.lock", async (assertOwned) => {
      assertOwned();
      const records = new ProjectWorkConfigs(root);
      if (this.selection?.repository && records.status(id, target).repository !== this.selection.repository) throw new WorkspaceError("TEAM_CHANGED", "选中的安装来源已改变，请重新查看状态。");
      return records.uninstall(id, target, commit, assertOwned);
    });
  }

  /** Complete files of the selected Skills from the working copy shown in Team Space, for export outside Git. Never fetches or installs. */
  async skillFiles(directory: string, ids: string[], projectId?: string) {
    const context = await this.currentTeam(directory, projectId);
    const snapshot = await this.snapshot(context, true);
    return { commit: snapshot.commit, skills: ids.map((id) => {
      const skill = snapshot.skills.find((item) => item.id === id);
      if (!skill) throw new WorkspaceError("SKILL_NOT_FOUND", `当前团队中找不到 Skill「${id}」，请刷新后重试。`);
      return skill;
    }) };
  }

  async preview(directory: string, id: string, projectId?: string, target?: ProjectSkillTarget, file = "SKILL.md") {
    const context = await this.currentTeam(directory, projectId);
    if (target && context.directory && !context.directory.targets.includes(target)) throw new WorkspaceError("CLIENT_DISABLED", "此工作目录尚未启用该客户端。");
    const snapshot = await this.snapshot(context, true);
    const skill = snapshot.skills.find((item) => item.id === id);
    if (!skill) throw new WorkspaceError("SKILL_NOT_FOUND", "当前团队中找不到这个 Skill，请先运行 skill list。");
    const selected = skill.files.find((item) => item.path === file);
    if (!selected) throw new WorkspaceError("SKILL_FILE_NOT_FOUND", "Skill 中没有该文件，请从预览的文件清单中选择。");
    let content: string;
    let encoding: "utf8" | "base64" = "utf8";
    try { content = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(selected.content, "base64")); }
    catch { content = selected.content; encoding = "base64"; }
    const root = target && (context.project?.root || this.selection?.directory) ? await this.projectRoot(directory, context.project?.id) : undefined;
    return this.commitForTeam(directory, context, () => ({
      teamId: context.team.id, repository: snapshot.repository, commit: snapshot.commit, id: skill.id, description: skill.description,
      file, content, encoding,
      files: skill.files.map((file) => ({ path: file.path, bytes: Buffer.from(file.content, "base64").length, executable: file.executable })),
      ...(root && target ? { destination: skillDestination(root, id, target) } : {}),
    }));
  }

  private async projectRoot(directory: string, projectId?: string): Promise<string> {
    if (this.selection && "teamId" in this.selection) {
      const context = await this.workspace.teamContext(this.selection.teamId, this.selection.connectionId, this.selection.directory, false);
      if (!context.directory) throw new WorkspaceError("LOCAL_DIRECTORY_REQUIRED", "请先选择接入的工作目录，再预览安装位置。");
      const root = await fs.realpath(context.directory.path);
      if (!(await fs.stat(root)).isDirectory()) throw new WorkspaceError("LOCAL_DIRECTORY_REQUIRED", "本地目录不可用，请重新选择。");
      return root;
    }
    const status = await this.workspace.status(directory, projectId);
    if (!status.project) throw new WorkspaceError("NO_PROJECT", "请进入已登记的项目或使用 --project。");
    if (status.project.root === null) {
      if (this.selection && (status.project.id !== this.selection.projectId || this.selection.root !== null)) throw new WorkspaceError("PROJECT_MISMATCH", "项目已改变，请重新选择。");
      const destination = this.selection?.directory;
      if (!destination || !path.isAbsolute(destination)) throw new WorkspaceError("LOCAL_DIRECTORY_REQUIRED", "请先选择本次安装或应用的本地目录。");
      const root = await fs.realpath(destination);
      if (!(await fs.stat(root)).isDirectory()) throw new WorkspaceError("LOCAL_DIRECTORY_REQUIRED", "请选择一个已有的本地目录。");
      return root;
    }
    const checkout = await inspectCheckout(directory) ?? await inspectCheckout(status.project.root);
    if (!checkout) throw new WorkspaceError("NO_PROJECT", "本地项目路径已不存在，请重新登记项目。");
    await this.workspace.status(checkout.root, status.project.id);
    if (this.selection && (status.project.id !== this.selection.projectId || !sameOptionalLocalPath(checkout.root, this.selection.root))) throw new WorkspaceError("PROJECT_MISMATCH", "项目绑定已改变，请刷新后重试。");
    return checkout.root;
  }

  async diff(directory: string, id: string, target: ProjectSkillTarget, projectId?: string, file?: string) {
    const context = await this.currentTeam(directory, projectId);
    if (target && context.directory && !context.directory.targets.includes(target)) throw new WorkspaceError("CLIENT_DISABLED", "此工作目录尚未启用该客户端。");
    const root = await this.projectRoot(directory, context.project?.id);
    return withAssetLock(root, ".agentrecall-skill-install.lock", async (assertOwned) => {
      const snapshot = await this.snapshot(context);
      const skill = snapshot.skills.find((item) => item.id === id);
      if (!skill) throw new WorkspaceError("SKILL_NOT_FOUND", "当前团队中找不到这个 Skill。");
      return this.commitForTeam(root, context, () => {
        assertOwned();
        return diffProjectSkill(root, skill, snapshot.repository, snapshot.commit, target, file);
      });
    });
  }

  async install(directory: string, id: string, target: ProjectSkillTarget, commit: string, projectId?: string, fromRevision?: string) {
    const context = await this.currentTeam(directory, projectId);
    if (target && context.directory && !context.directory.targets.includes(target)) throw new WorkspaceError("CLIENT_DISABLED", "此工作目录尚未启用该客户端。");
    const root = await this.projectRoot(directory, context.project?.id);
    return withAssetLock(root, ".agentrecall-skill-install.lock", async (assertOwned) => {
      new ProjectWorkConfigs(root).assertUnreferenced(id, target);
      const snapshot = await this.snapshot(context, true);
      if (snapshot.commit !== commit) throw new WorkspaceError("SNAPSHOT_CHANGED", "资产版本与预览不一致，请重新预览并使用返回的 --revision。");
      const skill = snapshot.skills.find((item) => item.id === id);
      if (!skill) throw new WorkspaceError("SKILL_NOT_FOUND", "当前团队中找不到这个 Skill。");
      const prepared = prepareSkillInstall(root, skill, snapshot.repository, snapshot.commit, target, fromRevision);
      try {
        return await this.commitForTeam(root, context, () => {
          assertOwned();
          new ProjectWorkConfigs(root).assertUnreferenced(id, target);
          return prepared.commit();
        });
      } finally { prepared.cleanup(); }
    });
  }

  async backups(directory: string, id: string, projectId?: string) {
    const root = await this.projectRoot(directory, projectId);
    return withAssetLock(root, ".agentrecall-skill-install.lock", async (assertOwned) => {
      assertOwned();
      return listSkillBackups(root, id);
    });
  }

  async rollback(directory: string, id: string, target: ProjectSkillTarget, backup: string, fromRevision: string | null, projectId?: string) {
    // Local recovery does not fetch team assets and remains available when disabled.
    const root = await this.projectRoot(directory, projectId);
    return withAssetLock(root, ".agentrecall-skill-install.lock", async (assertOwned) => {
      assertOwned();
      new ProjectWorkConfigs(root).assertUnreferenced(id, target);
      return rollbackProjectSkill(root, id, target, backup, fromRevision);
    });
  }

  async uninstall(directory: string, id: string, target: ProjectSkillTarget, projectId?: string) {
    // Explicit cleanup remains available when team access is disabled or removed.
    const root = await this.projectRoot(directory, projectId);
    return withAssetLock(root, ".agentrecall-skill-install.lock", async (assertOwned) => {
      assertOwned();
      new ProjectWorkConfigs(root).assertUnreferenced(id, target);
      return uninstallProjectSkill(root, id, target);
    });
  }
}
