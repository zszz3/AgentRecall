import { useEffect, useMemo, useRef, useState, type ReactElement, type ReactNode } from "react";
import {
  AlertTriangle, ArrowLeft, Cloud, Copy, Download, ExternalLink, FolderCode, FolderInput, FolderOpen, MoreHorizontal, Pencil, Plus, RefreshCw,
  Save, Share2, Trash2, Users, X,
} from "lucide-react";
import type { InstalledSkill, InstalledSkillsSnapshot } from "../../../../core/skill-manager";
import type { ManagedSkill, SkillInstallTarget, SkillPackageFileContent, SkillPackageFileEntry } from "../../../../core/managed-skill-library";
import { agentLabel, type SkillAgent } from "../../../../core/agent-skill-registry";
import type { SkillTrigger } from "../../../../core/session-store";
import type { RemoteSkill, SkillSyncSnapshot, SkillSyncUploadOutcome } from "../../../../core/skill-sync";
import type { SessionSource } from "../../../../core/types";
import type { TeamPayload } from "../../../../shared/ipc/team-workspace";
import type { TeamWorkspaceApi } from "../../../../preload/team-workspace";
import type { SkillsFeedback } from "../../app-types";
import { LIBRARY_DAYS } from "../../components/day-chart";
import { ResizableSplit } from "../../components/resizable-split";
import { localize, type LanguageMode } from "../../language";
import { Markdown } from "../../markdown";
import { markdownPreview, skillMarkdownBody } from "../../markdown-preview";
import { skillSourceLabel } from "../../skill-manager";
import { buildUnifiedSkillEntries } from "../../skill-sync-view-model";
import { MenuButton, type MenuItem } from "../../ui/menu";
import { Button, buttonClass, EmptyState, Notice, Segmented } from "../../ui/primitives";
import { AgentIcon } from "../sessions/agent-icon";
import { useTeamCatalogs, type TeamCatalogEntry } from "../team-workspace/use-team-catalogs";
import { ipcErrorText } from "../status/status-messages";
import { CloudSkillDetail } from "./cloud-skill-detail";
import { isManagedSkill } from "./managed-skill";
import { SkillCreateDialog } from "./skill-create-dialog";
import { SkillDiscoveryPane } from "./skill-discovery-pane";
import { agentsWithSkill, buildSkillEntries, skillInstallChoices, targetOfCopy, type SkillPlace } from "./skill-entries";
import { SkillFileTabs } from "./skill-file-tabs";
import { SkillList, type SkillSelection, type TeamSkillRow } from "./skill-list";
import { SkillSyncPanel } from "./skill-sync-panel";
import { SkillTargetDialog, TARGET_LABELS } from "./skill-target-dialog";
import { SkillTriggerChart, SkillTriggerList } from "./skill-trigger-history";

type Team = TeamCatalogEntry["team"];
type LocalPlace = Exclude<SkillPlace, { kind: "cloud" }>;
type TeamSkillItem = TeamSkillRow & { team: Team };
type TeamPreview = Extract<TeamPayload, { kind: "skill-preview" }>["value"];
type Tab = "history" | "content";

const AGENT_SOURCE: Record<SkillAgent, SessionSource> = {
  codex: "codex-cli", claude: "claude-cli", antigravity: "antigravity", deepseek: "deepseek-cli", zcode: "zcode-cli", "pi-desktop": "pi-desktop",
  cursor: "cursor-agent", codebuddy: "codebuddy-cli", qoder: "qoder", trae: "trae", pi: "pi-cli",
};

function isMarkdownPath(filePath: string): boolean {
  return /\.(md|markdown|mdx)$/i.test(filePath);
}

function joinSkillFilePath(directoryPath: string, relativePath: string): string {
  const sep = directoryPath.includes("\\") && !directoryPath.includes("/") ? "\\" : "/";
  const base = directoryPath.replace(/[\\/]+$/, "");
  const rel = relativePath.replace(/^[\\/]+/, "").replace(/[\\/]+/g, sep);
  return `${base}${sep}${rel}`;
}

export function SkillsPage({
  active, sidebarCollapsed = false, snapshot, syncSnapshot, loading, feedback, localSnapshot, localLoading, localError, language, revealLabel,
  onRefresh, onEnsureLocalLoaded, onRefreshLoadedLocal, onRefreshLocal, onUpload, onInstallRemote, onFetchVersion,
  onRefreshRemote, onCopySetupSql, onOpenSqlEditor, onCopyPath, onReveal, onDelete, onOpenTrigger,
  initialDiscoveryOpen, onInitialDiscoveryConsumed, discoveryOpen: controlledDiscoveryOpen, onDiscoveryOpenChange, onOpenTeamSpace, teamApi = window.sessionSearch.teamWorkspace,
}: {
  /** Whether the page is the one shown; uses are read again each time it is opened. */
  active: boolean;
  sidebarCollapsed?: boolean;
  snapshot: InstalledSkillsSnapshot;
  syncSnapshot: SkillSyncSnapshot;
  loading: boolean;
  feedback: SkillsFeedback;
  localSnapshot: InstalledSkillsSnapshot | null;
  localLoading: boolean;
  localError: string | null;
  language: LanguageMode;
  revealLabel: string;
  onRefresh: () => void;
  onEnsureLocalLoaded: () => void;
  onRefreshLoadedLocal: () => void;
  onRefreshLocal: () => void | Promise<void>;
  onUpload: (skill: InstalledSkill, force?: boolean) => Promise<SkillSyncUploadOutcome | null>;
  onInstallRemote: (remoteSkillId: string) => Promise<void>;
  onFetchVersion: (remoteSkillId: string) => Promise<RemoteSkill>;
  onRefreshRemote: () => void;
  onCopySetupSql: () => void;
  onOpenSqlEditor: () => void | Promise<void>;
  onCopyPath: (skillPath: string) => void;
  onReveal: (skillPath: string) => void;
  onDelete: (skill: InstalledSkill) => Promise<void>;
  onOpenTrigger: (trigger: SkillTrigger) => void;
  initialDiscoveryOpen?: boolean;
  onInitialDiscoveryConsumed?: () => void;
  discoveryOpen?: boolean;
  onDiscoveryOpenChange?: (open: boolean) => void;
  onOpenTeamSpace?: () => void;
  teamApi?: TeamWorkspaceApi;
}): ReactElement {
  const l = (en: string, zh: string) => localize(language, en, zh);
  const [internalDiscovering, setInternalDiscovering] = useState(Boolean(initialDiscoveryOpen));
  const discovering = controlledDiscoveryOpen ?? internalDiscovering;
  const setDiscovering = (next: boolean) => {
    if (onDiscoveryOpenChange) onDiscoveryOpenChange(next);
    else setInternalDiscovering(next);
  };
  const [triggers, setTriggers] = useState<SkillTrigger[] | null>(null);
  const [triggersError, setTriggersError] = useState<string | null>(null);
  const [selection, setSelection] = useState<SkillSelection | null>(null);
  const [tab, setTab] = useState<Tab | null>(null);
  const [pendingManagedId, setPendingManagedId] = useState<string | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [targetSkill, setTargetSkill] = useState<ManagedSkill | null>(null);
  const [confirmingDelete, setConfirmingDelete] = useState<InstalledSkill | null>(null);
  const [showSyncSetup, setShowSyncSetup] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ kind: "status" | "warning" | "alert"; text: string; action?: { label: string; run(): void } } | null>(null);
  const [teamRefresh, setTeamRefresh] = useState(0);
  const [teamPreview, setTeamPreview] = useState<{ key: string; value: TeamPreview | null; error: string | null } | null>(null);
  const [packageFiles, setPackageFiles] = useState<{ path: string; files: SkillPackageFileEntry[] } | null>(null);
  const [activeFile, setActiveFile] = useState("SKILL.md");
  const [loadedFile, setLoadedFile] = useState<{ skillPath: string; file: SkillPackageFileContent | null; error: string | null } | null>(null);
  const [editing, setEditing] = useState(false);
  const [editDraft, setEditDraft] = useState("");
  const [editBaseline, setEditBaseline] = useState("");
  const [pendingNav, setPendingNav] = useState<(() => void) | null>(null);
  const team = useTeamCatalogs(teamApi, teamRefresh);
  const teamPreviewRequestRef = useRef(0);
  const isEditDirty = editing && editDraft !== editBaseline;

  function guardEdit(action: () => void): void {
    if (!isEditDirty) {
      action();
      return;
    }
    setPendingNav(() => action);
  }

  useEffect(() => {
    if (!isEditDirty) return;
    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", handleBeforeUnload);
    return () => window.removeEventListener("beforeunload", handleBeforeUnload);
  }, [isEditDirty]);

  useEffect(() => {
    if (!active) return;
    let current = true;
    onEnsureLocalLoaded();
    onRefreshLoadedLocal();
    window.sessionSearch.listSkillTriggers(LIBRARY_DAYS).then(
      (next) => { if (current) { setTriggers(next); setTriggersError(null); } },
      (cause) => { if (current) setTriggersError(ipcErrorText(cause)); },
    );
    return () => { current = false; };
  }, [active, onEnsureLocalLoaded, onRefreshLoadedLocal]);

  useEffect(() => {
    if (!initialDiscoveryOpen) return;
    setDiscovering(true);
    onInitialDiscoveryConsumed?.();
  }, [initialDiscoveryOpen, onInitialDiscoveryConsumed]);

  const library = useMemo(() => snapshot.skills.filter(isManagedSkill), [snapshot.skills]);
  const cloudConfigured = syncSnapshot.status.kind !== "unconfigured";
  const cloud = useMemo(
    () => (cloudConfigured
      ? buildUnifiedSkillEntries(snapshot, syncSnapshot).flatMap((entry) => (!entry.local && entry.remote ? [entry.remote] : []))
      : []),
    [cloudConfigured, snapshot, syncSnapshot],
  );
  const agents = localSnapshot?.agents ?? [];
  const entries = useMemo(
    () => buildSkillEntries({ library, local: localSnapshot?.skills ?? [], copies: localSnapshot?.copies ?? [], cloud, triggers: triggers ?? [] }),
    [library, localSnapshot, cloud, triggers],
  );
  const connectedTeams = useMemo(() => (team.teams ?? []).map((entry) => entry.team), [team.teams]);
  const teamSkills = useMemo<TeamSkillItem[]>(() => {
    const items: TeamSkillItem[] = [];
    for (const { team: t, catalog } of team.teams ?? []) {
      for (const skill of catalog.assets?.skills ?? []) {
        items.push({ key: `${t.id}:${skill.id}`, team: t, teamName: t.name, id: skill.id, description: skill.description ?? "" });
      }
    }
    return items.sort((left, right) => left.team.name.localeCompare(right.team.name) || left.id.localeCompare(right.id));
  }, [team.teams]);

  const targets = useMemo(() => skillInstallChoices([], agents).map(({ target }) => target), [agents]);

  function select(next: SkillSelection): void {
    guardEdit(() => {
      setSelection(next);
      setTab(null);
      setNotice(null);
      setConfirmingDelete(null);
      setDiscovering(false);
      setPendingNav(null);
    });
  }

  useEffect(() => {
    if (!pendingManagedId) return;
    const added = entries.find((item) => item.home?.kind === "library" && item.home.skill.managedId === pendingManagedId);
    if (!added) return;
    setSelection({ kind: "skill", key: added.key });
    setTab(null);
    setDiscovering(false);
    setPendingManagedId(null);
  }, [entries, pendingManagedId]);

  const currentTeamSkill = selection?.kind === "team" ? teamSkills.find((item) => item.key === selection.key) ?? null : null;
  // Until the uses are read, the first Skill would only be the first by name.
  const isReady = triggers !== null || triggersError !== null;
  const entry = currentTeamSkill || !isReady ? null
    : (selection?.kind === "skill" ? entries.find((item) => item.key === selection.key) : undefined) ?? entries[0] ?? null;
  const project = entry ? entry.projects.find(({ key }) => selection?.kind === "skill" && key === selection.project) ?? (entry.home ? null : entry.projects[0]!) : null;
  const place: SkillPlace | null = project ? { kind: "agent", skill: project.skill } : entry?.home ?? null;
  const shownSelection: SkillSelection | null = currentTeamSkill ? selection
    : entry ? { kind: "skill", key: entry.key, ...(project ? { project: project.key } : {}) } : null;
  const currentSkillPath = place && place.kind !== "cloud" ? place.skill.path : null;

  useEffect(() => {
    setActiveFile("SKILL.md");
    setLoadedFile(null);
    setEditing(false);
    setPendingNav(null);
    if (!currentSkillPath || !window.sessionSearch.listSkillFiles) {
      setPackageFiles(null);
      return;
    }
    let active = true;
    void window.sessionSearch.listSkillFiles(currentSkillPath).then(
      (files) => { if (active) setPackageFiles({ path: currentSkillPath, files }); },
      () => { if (active) setPackageFiles(null); },
    );
    return () => { active = false; };
  }, [currentSkillPath]);

  // Load non-default file content when the user clicks another file tab.
  useEffect(() => {
    if (!currentSkillPath || activeFile === "SKILL.md" || !window.sessionSearch.readSkillFile) {
      setLoadedFile(null);
      return;
    }
    let active = true;
    setLoadedFile({ skillPath: currentSkillPath, file: null, error: null });
    void window.sessionSearch.readSkillFile(currentSkillPath, activeFile).then(
      (file) => { if (active) setLoadedFile({ skillPath: currentSkillPath, file, error: null }); },
      (cause) => { if (active) setLoadedFile({ skillPath: currentSkillPath, file: null, error: ipcErrorText(cause) }); },
    );
    return () => { active = false; };
  }, [currentSkillPath, activeFile]);

  // Load Team Skill preview when viewing a Team Skill.
  useEffect(() => {
    if (!currentTeamSkill) return;
    const requestId = ++teamPreviewRequestRef.current;
    const key = currentTeamSkill.key;
    setTeamPreview({ key, value: null, error: null });
    teamApi.request({
      action: "skill-preview",
      scope: { teamId: currentTeamSkill.team.id, repository: currentTeamSkill.team.repository },
      id: currentTeamSkill.id,
    }).then(
      (reply) => {
        if (requestId !== teamPreviewRequestRef.current) return;
        setTeamPreview(reply.ok && reply.data.kind === "skill-preview"
          ? { key, value: reply.data.value, error: null }
          : { key, value: null, error: reply.ok ? l("Could not open this Skill.", "无法打开这个 Skill。") : reply.error.message });
      },
      () => { if (requestId === teamPreviewRequestRef.current) setTeamPreview({ key, value: null, error: l("Could not open this Skill.", "无法打开这个 Skill。") }); },
    );
    return () => { teamPreviewRequestRef.current += 1; };
  }, [currentTeamSkill?.key, teamApi]);

  async function openTeamFile(item: TeamSkillItem, file: string) {
    const requestId = ++teamPreviewRequestRef.current;
    const key = item.key;
    setTeamPreview({ key, value: null, error: null });
    try {
      const reply = await teamApi.request({
        action: "skill-preview",
        scope: { teamId: item.team.id, repository: item.team.repository },
        id: item.id,
        file,
      });
      if (requestId !== teamPreviewRequestRef.current) return;
      setTeamPreview(reply.ok && reply.data.kind === "skill-preview"
        ? { key, value: reply.data.value, error: null }
        : { key, value: null, error: reply.ok ? l("Could not open this file.", "无法打开该文件。") : reply.error.message });
    } catch {
      if (requestId !== teamPreviewRequestRef.current) return;
      setTeamPreview({ key, value: null, error: l("Could not open this file.", "无法打开该文件。") });
    }
  }

  async function run(action: () => Promise<{ text: string; action?: { label: string; run(): void } } | string | void>) {
    setNotice(null);
    setBusy(true);
    try {
      const result = await action();
      if (typeof result === "string") setNotice({ kind: "status", text: result });
      else if (result) setNotice({ kind: "status", text: result.text, action: result.action });
    } catch (cause) {
      setNotice({ kind: "alert", text: ipcErrorText(cause) });
    } finally {
      setBusy(false);
    }
  }

  function refreshAll() {
    onRefresh();
    void onRefreshLocal();
    setTeamRefresh((value) => value + 1);
    void window.sessionSearch.listSkillTriggers(LIBRARY_DAYS).then(setTriggers, (cause) => setTriggersError(ipcErrorText(cause)));
  }

  function libraryChanged(managedId: string) {
    setPendingManagedId(managedId);
    onRefresh();
    void onRefreshLocal();
  }

  async function updateTargets(skill: ManagedSkill, next: SkillInstallTarget[], forceTargets: SkillInstallTarget[], done: string) {
    const { retainedBackupPaths } = await window.sessionSearch.updateManagedSkillTargets(skill.managedId, next, forceTargets);
    onRefresh();
    void onRefreshLocal();
    return retainedBackupPaths.length ? `${done} ${l(`Backups were kept: ${retainedBackupPaths.join(", ")}`, `保留了备份：${retainedBackupPaths.join("、")}`)}` : done;
  }

  /** Puts the Skill into one more folder; a Skill that is not in the library yet is copied there first. */
  async function install(from: LocalPlace, target: SkillInstallTarget, name: string) {
    const done = l(`Added to ${name}.`, `已装到 ${name}。`);
    if (from.kind === "library") {
      const installed = from.skill.installations.filter(({ state }) => state === "installed").map((item) => item.target);
      return updateTargets(from.skill, [...installed, target], [], done);
    }
    const result = await window.sessionSearch.adoptLocalSkill(from.skill.path, target);
    libraryChanged(result.managedId);
    return done;
  }

  async function shareSkillToTeam(targetTeam: Team, place: LocalPlace) {
    let managedId: string;
    if (place.kind === "library") {
      managedId = place.skill.managedId;
    } else if (window.sessionSearch.adoptLocalSkill) {
      const adopted = await window.sessionSearch.adoptLocalSkill(place.skill.path);
      managedId = adopted.managedId;
      onRefresh();
      void onRefreshLocal();
    } else {
      const [imported] = await window.sessionSearch.importLocalSkills([place.skill.path]);
      if (!imported?.managedId) throw new Error(l("Could not prepare this Skill for sharing.", "无法准备分享此 Skill。"));
      managedId = imported.managedId;
      onRefresh();
    }
    const reply = await teamApi.request({
      action: "workspace-stage",
      scope: { teamId: targetTeam.id, repository: targetTeam.repository },
      items: [{ kind: "library-skill", key: `library-skill:${managedId}`, skill: managedId }],
    });
    if (!reply.ok) throw new Error(reply.error.message);
    return {
      text: l(`Staged “${place.skill.name}” for team ${targetTeam.name}. Push in Team Space to publish.`, `已将「${place.skill.name}」加入团队 ${targetTeam.name} 的待发布清单。`),
      action: onOpenTeamSpace ? { label: l("Open Team Space", "去团队空间发布"), run: onOpenTeamSpace } : undefined,
    };
  }

  async function copyTeamSkillToLocal(item: TeamSkillItem) {
    const reply = await teamApi.request({
      action: "skill-copy",
      scope: { teamId: item.team.id, repository: item.team.repository },
      id: item.id,
    });
    if (!reply.ok) throw new Error(reply.error.message);
    onRefresh();
    void onRefreshLocal();
    return {
      text: reply.data.kind === "complete" ? reply.data.message : l(`Installed “${item.id}” on this machine.`, `已将「${item.id}」装到本机。`),
      action: { label: l("Open it", "去看看"), run: () => setPendingManagedId(item.id) },
    };
  }

  async function importFromFolder() {
    if (!window.sessionSearch.importSkillFolder) return;
    await run(async () => {
      const result = await window.sessionSearch.importSkillFolder();
      if (!result) return;
      libraryChanged(result.managedId);
      return l(`Imported “${result.skill.name}” from folder.`, `已从本地目录导入「${result.skill.name}」。`);
    });
  }

  async function openExternalEditor(skillPath: string) {
    if (window.sessionSearch.openSkillFile) {
      await run(async () => {
        await window.sessionSearch.openSkillFile(skillPath);
      });
    } else {
      onReveal(skillPath);
    }
  }

  async function saveInlineEdit(skill: ManagedSkill): Promise<boolean> {
    if (!window.sessionSearch.updateManagedSkillFile) return false;
    let savedOk = false;
    await run(async () => {
      const saved = await window.sessionSearch.updateManagedSkillFile(skill.managedId, activeFile, editDraft);
      setEditing(false);
      if (activeFile !== "SKILL.md") {
        setLoadedFile({ skillPath: skill.path, file: saved, error: null });
      }
      savedOk = true;
      onRefresh();
      return l(`Saved ${activeFile}.`, `已保存 ${activeFile}。`);
    });
    return savedOk;
  }

  async function confirmDelete(skill: InstalledSkill) {
    setConfirmingDelete(null);
    await run(async () => {
      await onDelete(skill);
      if (!isManagedSkill(skill)) await onRefreshLocal();
    });
  }

  const renderShareButton = (from: LocalPlace) => {
    if (connectedTeams.length === 0) return null;
    const label = l("Share to team", "分享到团队");
    if (connectedTeams.length === 1) {
      return <Button size="sm" icon={<Share2 size={14} />} disabled={busy} onClick={() => void run(() => shareSkillToTeam(connectedTeams[0]!, from))}>{label}</Button>;
    }
    return (
      <MenuButton
        label={label} text={label} icon={<Share2 size={14} />} className={buttonClass("secondary", "sm")} disabled={busy}
        items={connectedTeams.map((item) => ({ key: item.id, label: item.name, onSelect: () => void run(() => shareSkillToTeam(item, from)) }))}
      />
    );
  };

  const noticeLine = notice ? (
    <Notice kind={notice.kind === "alert" ? "error" : notice.kind === "warning" ? "warning" : "success"} className="skill-notice-bar">
      <span>{notice.text}</span>
      {notice.action ? (
        <Button size="sm" variant="secondary" onClick={notice.action.run}>{notice.action.label}</Button>
      ) : null}
    </Notice>
  ) : null;

  const deleteConfirm = (skill: InstalledSkill) => {
    if (confirmingDelete?.path !== skill.path) return null;
    const projectName = entry?.projects.find((item) => item.skill.path === skill.path)?.name ?? null;
    return (
      <div className="catalog-confirm" role="group" aria-label={l("Confirm deletion", "确认删除")}>
        <span>
          {isManagedSkill(skill)
            ? l(`Delete ${skill.name} from the Skill library? It is also removed from every enabled agent.`, `从 Skill 库删除 ${skill.name}？它也会从已启用的 Agent 中移除。`)
            : projectName
              ? l(
                  `Delete ${skill.name} from Project · ${projectName} (${skill.directoryPath})? This permanently deletes its folder.`,
                  `从项目「${projectName}」删除 ${skill.name}（${skill.directoryPath}）？这会永久删除该目录。`,
                )
              : l(
                  `Delete ${skill.name} from ${skillSourceLabel(skill.source)} (${skill.directoryPath})? This permanently deletes its folder.`,
                  `从 ${skillSourceLabel(skill.source)} 删除 ${skill.name}（${skill.directoryPath}）？这会永久删除它的目录。`,
                )}
        </span>
        <Button size="sm" onClick={() => setConfirmingDelete(null)}>{l("Cancel", "取消")}</Button>
        <Button size="sm" variant="danger" disabled={busy} onClick={() => void confirmDelete(skill)}>{l("Delete", "删除")}</Button>
      </div>
    );
  };

  const renderSkillContent = (skill: InstalledSkill, managed: ManagedSkill | null) => {
    const files = packageFiles?.path === skill.path ? packageFiles.files : [];
    const currentText = activeFile === "SKILL.md"
      ? skill.markdown
      : (loadedFile?.skillPath === skill.path ? loadedFile.file?.content ?? "" : "");
    const isBinary = activeFile !== "SKILL.md" && loadedFile?.skillPath === skill.path && loadedFile.file?.encoding === "binary";
    const isTruncated = activeFile === "SKILL.md"
      ? new TextEncoder().encode(skill.markdown).byteLength >= 256 * 1024
      : Boolean(loadedFile?.skillPath === skill.path && loadedFile.file?.truncated);
    const fileError = activeFile !== "SKILL.md" && loadedFile?.skillPath === skill.path ? loadedFile.error : null;
    const isLoadingFile = activeFile !== "SKILL.md" && loadedFile?.skillPath === skill.path && !loadedFile.file && !loadedFile.error;

    return (
      <div className="skill-content">
        <div className="skill-content-header">
          {files.length > 1 ? (
            <SkillFileTabs
              files={files}
              activeFile={activeFile}
              ariaLabel={l("Skill files", "Skill 文件")}
              language={language}
              onSelect={(filePath) => {
                if (filePath === activeFile) return;
                guardEdit(() => {
                  setActiveFile(filePath);
                  setEditing(false);
                  setPendingNav(null);
                });
              }}
            />
          ) : (
            <h4>{activeFile}</h4>
          )}
          {managed && !isBinary && !isTruncated && !isLoadingFile && !fileError && typeof window.sessionSearch.updateManagedSkillFile === "function" ? (
            editing ? (
              <div className="skill-inline-editor-actions">
                <Button size="sm" icon={<X size={13} />} disabled={busy} onClick={() => { setEditing(false); setPendingNav(null); }}>
                  {l("Cancel", "取消")}
                </Button>
                <Button size="sm" variant="primary" icon={<Save size={13} />} disabled={busy} onClick={() => void saveInlineEdit(managed)}>
                  {l("Save", "保存")}
                </Button>
              </div>
            ) : (
              <Button size="sm" variant="ghost" icon={<Pencil size={13} />} onClick={() => { setEditDraft(currentText); setEditBaseline(currentText); setEditing(true); }}>
                {l("Edit", "编辑")}
              </Button>
            )
          ) : managed && isTruncated && !isBinary ? (
            <Button
              size="sm"
              variant="ghost"
              icon={<ExternalLink size={13} />}
              onClick={() => void openExternalEditor(activeFile === "SKILL.md" ? skill.path : joinSkillFilePath(skill.directoryPath, activeFile))}
            >
              {l("Open full file", "在编辑器中打开完整文件")}
            </Button>
          ) : null}
        </div>
        {isTruncated && !isBinary ? (
          <Notice kind="info">{l("This file exceeds 256 KB and is read-only inline to prevent truncation. Open it in your default editor to modify it.", "该文件超过 256 KB，为防止截断覆写已禁用在线编辑，请用默认编辑器打开修改。")}</Notice>
        ) : null}
        {pendingNav ? (
          <div className="catalog-confirm" role="group" aria-label={l("Unsaved changes", "未保存的修改")}>
            <span>{l("You have unsaved edits to this file.", "当前文件有未保存的修改。")}</span>
            <Button size="sm" onClick={() => setPendingNav(null)}>{l("Keep editing", "继续编辑")}</Button>
            <Button size="sm" variant="danger" onClick={() => { const next = pendingNav; setPendingNav(null); setEditing(false); next(); }}>{l("Discard", "放弃修改")}</Button>
            <Button size="sm" variant="primary" disabled={busy} onClick={() => {
              const next = pendingNav;
              if (!managed) return;
              void saveInlineEdit(managed).then((saved) => {
                if (!saved) return;
                setPendingNav(null);
                next();
              });
            }}>{l("Save", "保存")}</Button>
          </div>
        ) : null}

        {fileError ? (
          <Notice kind="error">{fileError}</Notice>
        ) : isLoadingFile ? (
          <p className="catalog-detail-status">{l("Loading file…", "正在读取文件…")}</p>
        ) : isBinary ? (
          <p className="catalog-detail-status">{l("Binary file — open the folder to inspect it.", "二进制文件，请打开目录查看。")}</p>
        ) : editing ? (
          <textarea
            className="skill-inline-editor"
            aria-label={l(`Edit ${activeFile}`, `编辑 ${activeFile}`)}
            value={editDraft}
            rows={18}
            onChange={(event) => setEditDraft(event.currentTarget.value)}
          />
        ) : isMarkdownPath(activeFile) ? (
          <div className="catalog-markdown">
            <Markdown
              text={markdownPreview(
                activeFile.toLowerCase() === "skill.md" ? skillMarkdownBody(currentText) : currentText,
                24_000,
                l("… (truncated)", "…（已截断）"),
              )}
              language={language}
            />
          </div>
        ) : (
          <pre className="catalog-code">{currentText}</pre>
        )}
      </div>
    );
  };

  /** Where the Skill is: a pill per agent, and the ways to add or remove one. */
  const renderPlaces = (from: LocalPlace) => {
    const managed = from.kind === "library" ? from.skill : null;
    const own = project ? [] : entry!.copies.filter(({ source }) => !source.endsWith("-project"));
    const having = agentsWithSkill(own, agents);
    const isReadOnly = from.kind === "agent" && (from.skill.source === "codex-system" || from.skill.source === "claude-plugin");
    const choices = isReadOnly ? [] : skillInstallChoices(entry!.copies, agents);
    return (
      <div className="skill-places" role="group" aria-label={l("Where it is", "装在哪")}>
        {project ? (
          <MenuButton
            label={project.name} text={project.name} icon={<FolderCode size={14} />} className="skill-place"
            items={[{ key: "reveal", label: revealLabel, hint: project.skill.directoryPath, icon: <FolderOpen size={14} />, onSelect: () => onReveal(project.skill.path) }]}
          />
        ) : having.map(({ agent, copy }) => {
          const target = targetOfCopy(copy);
          const serves = having.filter((item) => item.copy === copy).map((item) => agentLabel(item.agent)).join(l(", ", "、"));
          const isManaged = managed?.installations.some((item) => item.target === target && item.state === "installed");
          return (
            <MenuButton
              key={agent} label={agentLabel(agent)} text={agentLabel(agent)} className="skill-place" disabled={busy}
              icon={<AgentIcon source={AGENT_SOURCE[agent]} size={14} decorative />}
              items={[
                { key: "reveal", label: revealLabel, hint: copy.path, icon: <FolderOpen size={14} />, onSelect: () => onReveal(copy.path) },
                ...(managed && target && isManaged ? [{
                  key: "remove", label: l(`Remove from ${serves}`, `从 ${serves} 移除`), icon: <Trash2 size={14} />, danger: true,
                  onSelect: () => void run(() => updateTargets(
                    managed, managed.installations.filter((item) => item.state === "installed" && item.target !== target).map((item) => item.target), [],
                    l(`Removed from ${serves}.`, `已从 ${serves} 移除。`),
                  )),
                }] : []),
              ]}
            />
          );
        })}
        {choices.length > 0 ? (
          <MenuButton
            label={l("Add to an agent", "装到 Agent")} disabled={busy} icon={<Plus size={13} />} className="skill-place is-add"
            text={having.length || project ? l("Add to another agent", "装到其他 Agent") : l("Add to an agent", "装到 Agent")}
            items={choices.map(({ target, agents: served }) => {
              const names = served.map(agentLabel).join(l(", ", "、"));
              return {
                key: target,
                label: target === "codex-shared" ? l("The folder several agents share", "多个 Agent 共用的目录") : names,
                hint: target === "codex-shared" ? names : undefined,
                icon: target === "codex-shared" ? <Users size={14} /> : <AgentIcon source={AGENT_SOURCE[served[0]!]} size={14} decorative />,
                onSelect: () => void run(() => install(from, target, names)),
              };
            })}
          />
        ) : null}
      </div>
    );
  };

  const header = (title: string, description: string, actions: ReactNode) => (
    <header className="skill-head">
      <div><h2>{title}</h2><p title={description}>{description}</p></div>
      <div className="skill-head-actions">{actions}</div>
    </header>
  );

  const renderSkill = (from: LocalPlace) => {
    const { skill } = from;
    const managed = from.kind === "library" ? from.skill : null;
    const isReadOnly = skill.source === "codex-system" || skill.source === "claude-plugin";
    const shownTab = tab ?? (entry!.triggers.length > 0 ? "history" : "content");
    const isSyncShown = managed && (cloudConfigured || showSyncSetup);
    const more: MenuItem[] = [
      { key: "open", label: l("Open in the default editor", "用默认编辑器打开"), icon: <ExternalLink size={14} />, onSelect: () => void openExternalEditor(skill.path) },
      { key: "reveal", label: revealLabel, icon: <FolderOpen size={14} />, onSelect: () => onReveal(skill.path) },
      { key: "copy", label: l("Copy path", "复制路径"), icon: <Copy size={14} />, onSelect: () => onCopyPath(skill.path) },
      ...(managed?.installations.some(({ state }) => state === "conflict")
        ? [{ key: "resolve", label: l("Replace other copies…", "替换其他位置的副本…"), icon: <AlertTriangle size={14} />, onSelect: () => setTargetSkill(managed) }] : []),
      ...(managed && !isSyncShown ? [{ key: "cloud-sync", label: l("Personal cloud sync…", "个人云端同步…"), icon: <Cloud size={14} />, onSelect: () => { setShowSyncSetup(true); setTab("content"); } }] : []),
      ...(isReadOnly ? [] : [{ key: "delete", label: l("Delete…", "删除…"), icon: <Trash2 size={14} />, danger: true, onSelect: () => setConfirmingDelete(skill) }]),
    ];
    return (
      <>
        {header(skill.name, skill.description, <>
          {managed && shownTab === "history" && new TextEncoder().encode(skill.markdown).byteLength < 256 * 1024 ? (
            <Button size="sm" icon={<Pencil size={14} />} onClick={() => { setTab("content"); setActiveFile("SKILL.md"); setEditDraft(skill.markdown); setEditBaseline(skill.markdown); setEditing(true); }}>{l("Edit", "编辑")}</Button>
          ) : null}
          {isReadOnly || project ? null : renderShareButton(from)}
          <MenuButton label={l("More actions", "更多操作")} icon={<MoreHorizontal size={15} />} className={buttonClass("secondary", "sm", true)} items={more} />
        </>)}
        {noticeLine}
        {deleteConfirm(skill)}
        {renderPlaces(from)}
        <section className="skill-card skill-body">
          <div className="skill-body-head">
            <Segmented<Tab>
              label={l("Skill details", "Skill 详情")} value={shownTab} onChange={(next) => {
                if (next === shownTab) return;
                guardEdit(() => { setTab(next); setEditing(false); setPendingNav(null); });
              }}
              options={[{ value: "history", label: l("Uses", "触发记录") }, { value: "content", label: l("Content", "内容") }]}
            />
            {entry!.triggers.length > 0 ? <SkillTriggerChart triggers={entry!.triggers} language={language} /> : null}
          </div>
          {shownTab === "history" ? (
            <SkillTriggerList key={entry!.key} triggers={entry!.triggers} language={language} onOpen={onOpenTrigger} />
          ) : (
            <>
              {managed && isSyncShown ? (
                <SkillSyncPanel
                  skill={managed}
                  entry={buildUnifiedSkillEntries(snapshot, syncSnapshot).find((item) => item.local?.path === managed.path) ?? null}
                  remoteOnlyGroups={cloud} snapshot={syncSnapshot} busy={busy || loading} language={language}
                  onUpload={(target, force) => onUpload(target, force)} onInstallRemote={onInstallRemote} onFetchVersion={onFetchVersion}
                  onRefresh={onRefreshRemote} onCopySetupSql={onCopySetupSql} onOpenSqlEditor={onOpenSqlEditor}
                />
              ) : null}
              {renderSkillContent(skill, managed)}
            </>
          )}
        </section>
      </>
    );
  };

  const renderTeamSkill = (item: TeamSkillItem) => {
    const loaded = teamPreview?.key === item.key ? teamPreview : null;
    const isLocal = library.some((skill) => [skill.managedId, skill.name].some((name) => name.toLowerCase() === item.id.toLowerCase()));
    return (
      <>
        {header(item.id, item.description, <>
          <Button size="sm" variant="primary" icon={<Download size={14} />} disabled={busy} onClick={() => void run(() => copyTeamSkillToLocal(item))}>
            {isLocal ? l("Update the local copy", "更新本机的") : l("Get a local copy", "装到本机")}
          </Button>
          {onOpenTeamSpace ? <Button size="sm" icon={<Users size={14} />} onClick={onOpenTeamSpace}>{l("Open Team Space", "去团队空间")}</Button> : null}
        </>)}
        {noticeLine}
        {loaded?.error ? <Notice kind="error">{loaded.error}</Notice> : null}
        {loaded?.value ? (
          <section className="skill-card skill-body">
            {loaded.value.files.length > 1 ? (
              <SkillFileTabs
                files={loaded.value.files}
                activeFile={loaded.value.file}
                ariaLabel={l("Team Skill files", "团队 Skill 文件")}
                language={language}
                onSelect={(filePath) => void openTeamFile(item, filePath)}
              />
            ) : (
              <h4>{loaded.value.file}</h4>
            )}
            {loaded.value.encoding === "utf8" ? (
              isMarkdownPath(loaded.value.file) ? (
                <div className="catalog-markdown">
                  <Markdown
                    text={markdownPreview(
                      loaded.value.file.toLowerCase().endsWith("skill.md") ? skillMarkdownBody(loaded.value.content) : loaded.value.content,
                      24_000,
                      l("… (truncated)", "…（已截断）"),
                    )}
                    language={language}
                  />
                </div>
              ) : (
                <pre className="catalog-code">{loaded.value.content}</pre>
              )
            ) : (
              <p className="catalog-detail-status">{l("Binary file.", "二进制文件。")}</p>
            )}
          </section>
        ) : !loaded?.error ? <p className="skill-empty-note">{l("Loading SKILL.md…", "正在读取 SKILL.md…")}</p> : null}
      </>
    );
  };

  let detail: ReactNode;
  if (currentTeamSkill) detail = renderTeamSkill(currentTeamSkill);
  else if (place?.kind === "cloud") {
    detail = <>{noticeLine}<CloudSkillDetail group={place.group} busy={busy || loading} language={language} onInstall={onInstallRemote} onFetchVersion={onFetchVersion} /></>;
  } else if (place) detail = renderSkill(place);
  else if (!isReady || loading || localLoading) detail = <p className="skill-empty-note">{l("Looking for Skills…", "正在查找 Skill…")}</p>;
  else {
    detail = <>{noticeLine}<EmptyState
      title={l("No Skills yet", "还没有 Skill")}
      description={l("Find one on skills.sh, import a folder, or write your own.", "可以从 skills.sh 找一个，从本地目录导入，或者自己写一个。")}
      action={<Button variant="primary" icon={<Download size={14} />} onClick={() => setDiscovering(true)}>{l("Find on skills.sh", "从 skills.sh 查找")}</Button>}
    /></>;
  }

  const addItems: MenuItem[] = [
    { key: "discover", label: l("Find on skills.sh…", "从 skills.sh 查找…"), icon: <Download size={14} />, onSelect: () => guardEdit(() => setDiscovering(true)) },
    { key: "folder", label: l("Import a folder…", "从本地目录导入…"), icon: <FolderInput size={14} />, onSelect: () => guardEdit(() => void importFromFolder()) },
    { key: "new", label: l("Write a new Skill…", "新建 Skill…"), icon: <Plus size={14} />, onSelect: () => guardEdit(() => setCreateOpen(true)) },
    { key: "refresh", label: l("Look for Skills again", "重新查找"), icon: <RefreshCw size={14} />, disabled: loading || localLoading, onSelect: () => guardEdit(refreshAll) },
  ];

  const detailPane = (
    <div className="skill-detail">
      {feedback ? <Notice kind={feedback.kind}>{feedback.message}</Notice> : null}
      {[localError, triggersError].map((message) => message ? <Notice key={message} kind="error">{message}</Notice> : null)}
      {team.problems.map((problem) => <Notice key={problem.team} kind="error">{problem.team ? `${problem.team}: ` : ""}{problem.message}</Notice>)}
      {discovering ? (
        <>
          <Button size="sm" variant="ghost" icon={<ArrowLeft size={14} />} onClick={() => setDiscovering(false)}>{l("Back", "返回")}</Button>
          {noticeLine}
          <div className="skill-card skill-discover">
            <SkillDiscoveryPane
              language={language}
              availableTargets={targets}
              targetLabels={TARGET_LABELS}
              onImported={(managedId, installedTargets, installError) => {
                libraryChanged(managedId);
                setNotice(installError
                  ? {
                      kind: "warning",
                      text: l(
                        `Added to the Skill library, but enabling in the selected agents failed: ${installError}`,
                        `已加入 Skill 库，但启用到所选 Agent 失败：${installError}`,
                      ),
                    }
                  : {
                      kind: "status",
                      text: installedTargets.length
                        ? l(`Installed to ${installedTargets.map((t) => TARGET_LABELS[t]).join(", ")}.`, `已安装并启用到 ${installedTargets.map((t) => TARGET_LABELS[t]).join("、")}。`)
                        : l("Added to the Skill library.", "已加入 Skill 库。"),
                    });
              }}
            />
          </div>
        </>
      ) : detail}
    </div>
  );

  return (
    <section className="skill-page" aria-label="Skills">
      {discovering ? detailPane : (
        <ResizableSplit
          className="skill-split"
          label={l("Resize the Skill list", "调整 Skill 列表宽度")}
          storageKey="agent-recall-library-split"
          initialWidth={280}
          minWidth={220}
          maxWidth={380}
          collapsed={sidebarCollapsed}
        >
          <SkillList
            entries={isReady ? entries : []} teamSkills={teamSkills} selection={shownSelection} language={language}
            loading={!isReady || loading || localLoading} onSelect={select}
            action={<MenuButton label={l("Add a Skill", "添加 Skill")} icon={<Plus size={15} />} className={buttonClass("secondary", "sm", true)} items={addItems} />}
          />
          {detailPane}
        </ResizableSplit>
      )}

      {targetSkill ? (
        <SkillTargetDialog
          open
          skill={targetSkill}
          busy={busy}
          language={language}
          onClose={() => setTargetSkill(null)}
          onSave={async (targets, forceTargets) => {
            setBusy(true);
            try {
              const text = await updateTargets(targetSkill, targets, forceTargets, l(`Updated ${targetSkill.name}.`, `已更新 ${targetSkill.name}。`));
              setTargetSkill(null);
              setNotice({ kind: "status", text });
            } finally {
              setBusy(false);
            }
          }}
        />
      ) : null}

      <SkillCreateDialog
        open={createOpen}
        language={language}
        availableTargets={targets}
        targetLabels={TARGET_LABELS}
        onClose={() => setCreateOpen(false)}
        onCreated={(managedId, installedTargets, installError) => {
          libraryChanged(managedId);
          setNotice(installError
            ? {
                kind: "warning",
                text: l(
                  `Created “${managedId}”, but enabling in the selected agents failed: ${installError}`,
                  `已创建「${managedId}」，但启用到所选 Agent 失败：${installError}`,
                ),
              }
            : {
                kind: "status",
                text: installedTargets.length
                  ? l(`Created “${managedId}” and enabled in ${installedTargets.map((t) => TARGET_LABELS[t]).join(", ")}.`, `已创建「${managedId}」并启用到 ${installedTargets.map((t) => TARGET_LABELS[t]).join("、")}。`)
                  : l(`Created “${managedId}”.`, `已创建「${managedId}」。`),
              });
        }}
      />
    </section>
  );
}
