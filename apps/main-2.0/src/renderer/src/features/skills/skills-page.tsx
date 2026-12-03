import { useEffect, useMemo, useRef, useState, type ReactElement, type ReactNode } from "react";
import {
  AlertTriangle,
  Check,
  Cloud,
  Copy,
  Download,
  ExternalLink,
  FolderCode,
  FolderInput,
  FolderOpen,
  MoreHorizontal,
  Package,
  Pencil,
  Plus,
  RefreshCw,
  Save,
  Share2,
  Shield,
  Trash2,
  Users,
  X,
} from "lucide-react";
import type { InstalledSkill, InstalledSkillsSnapshot, SkillSource } from "../../../../core/skill-manager";
import type {
  ManagedSkill,
  ManagedSkillInstallation,
  SkillInstallTarget,
  SkillPackageFileContent,
  SkillPackageFileEntry,
} from "../../../../core/managed-skill-library";
import { AGENT_SKILL_REGISTRY, installTargetForSkillSource } from "../../../../core/agent-skill-registry";
import type { RemoteSkill, RemoteSkillGroup, SkillSyncSnapshot, SkillSyncUploadOutcome } from "../../../../core/skill-sync";
import type { TeamPayload } from "../../../../shared/ipc/team-workspace";
import type { TeamWorkspaceApi } from "../../../../preload/team-workspace";
import type { SkillsFeedback } from "../../app-types";
import { ResizableSplit } from "../../components/resizable-split";
import { localize, type LanguageMode } from "../../language";
import { Markdown } from "../../markdown";
import { markdownPreview, skillMarkdownBody } from "../../markdown-preview";
import { skillSourceLabel } from "../../skill-manager";
import { buildUnifiedSkillEntries } from "../../skill-sync-view-model";
import { CatalogDetail, CatalogGroup, CatalogItem, CatalogPage, CatalogSearch } from "../../ui/catalog";
import { MenuButton, type MenuItem } from "../../ui/menu";
import { Badge, Button, buttonClass, EmptyState, IconButton, Notice, Segmented } from "../../ui/primitives";
import { useTeamCatalogs, type TeamCatalogEntry } from "../team-workspace/use-team-catalogs";
import { CloudSkillDetail } from "./cloud-skill-detail";
import { isManagedSkill } from "./managed-skill";
import { SkillCreateDialog } from "./skill-create-dialog";
import { SkillDiscoveryPane } from "./skill-discovery-pane";
import { SkillFileTabs } from "./skill-file-tabs";
import { SkillSyncPanel } from "./skill-sync-panel";
import { SkillTargetDialog } from "./skill-target-dialog";
import { ipcErrorText } from "../status/status-messages";

type Team = TeamCatalogEntry["team"];
type SkillsView = "mine" | "team" | "discover";
type MineScope = "global" | "project";
type GlobalFilter = "all" | "inactive" | "system" | "cloud" | `agent:${string}`;
type Place =
  | { kind: "library"; skill: ManagedSkill }
  | { kind: "agent"; skill: InstalledSkill }
  | { kind: "cloud"; group: RemoteSkillGroup };
interface ProjectSkillRef {
  projectKey: string;
  projectName: string;
  projectPath: string;
  agentFolder: string;
  sourceLabel: string;
  skill: InstalledSkill;
}
interface LocalEntry {
  key: string;
  name: string;
  description: string;
  home: Place;
  places: Place[];
  projectLabels: string[];
  projectRefs: ProjectSkillRef[];
}
interface ProjectGroup {
  projectKey: string;
  displayName: string;
  projectPath: string;
  items: Array<{ entry: LocalEntry; agentFolders: string[] }>;
}
interface TeamSkillItem {
  key: string;
  team: Team;
  id: string;
  description: string;
}
type TeamPreview = Extract<TeamPayload, { kind: "skill-preview" }>["value"];

const DEFAULT_PRIMARY_TARGETS: SkillInstallTarget[] = ["codex", "codex-shared", "claude", "antigravity", "cursor"];
const TARGET_NAMES: Record<SkillInstallTarget, string> = {
  codex: "Codex",
  "codex-shared": "Shared (.agents)",
  claude: "Claude Code",
  antigravity: "Antigravity (agy)",
  cursor: "Cursor",
  codebuddy: "CodeBuddy",
  qoder: "Qoder",
  trae: "Trae",
  pi: "Pi",
};
const CANONICAL_AGENT_ORDER = Object.values(TARGET_NAMES);
const PROJECT_SKILL_DIR_SUFFIXES = [
  ...new Set([
    ".agents/skills",
    ...AGENT_SKILL_REGISTRY.flatMap((entry) => (entry.skillDir ? [entry.skillDir] : [])),
  ]),
].sort((left, right) => right.length - left.length);

function isMarkdownPath(filePath: string): boolean {
  return /\.(md|markdown|mdx)$/i.test(filePath);
}

function isReadonlySystemSource(source: SkillSource): boolean {
  return source === "codex-system" || source === "claude-plugin";
}

function normalizeSkillKey(value: string): string {
  return value.trim().toLowerCase().replace(/[\s_]+/g, "-").replace(/-+/g, "-");
}

function folderBasename(directoryPath: string): string {
  return directoryPath.split(/[\\/]/).filter(Boolean).at(-1) ?? "";
}

function normalizeProjectKey(projectPath: string): string {
  const normalized = projectPath.replace(/\\/g, "/").replace(/\/+$/, "") || "/";
  // Preserve case on case-sensitive POSIX filesystems; fold case only on Windows drive/UNC paths.
  return /^[a-zA-Z]:(?:\/|$)|^\/\//.test(normalized) ? normalized.toLowerCase() : normalized;
}

function normalizeExtractedProjectPath(rawProjectPath: string, sourcePath: string): string {
  if (/^[a-zA-Z]:$/.test(rawProjectPath)) {
    return `${rawProjectPath}${sourcePath.includes("\\") ? "\\" : "/"}`;
  }
  return rawProjectPath || "/";
}

function projectRefFromSkill(skill: InstalledSkill): ProjectSkillRef | null {
  if (!skill.source.endsWith("-project")) return null;
  const trimmed = skill.rootPath.replace(/[\\/]+$/, "");
  const slashPath = trimmed.replace(/\\/g, "/");
  const lowerSlashPath = slashPath.toLowerCase();

  for (const suffix of PROJECT_SKILL_DIR_SUFFIXES) {
    const normalizedSuffix = `/${suffix.toLowerCase()}`;
    if (lowerSlashPath.endsWith(normalizedSuffix)) {
      const rawProjectPath = trimmed.slice(0, trimmed.length - normalizedSuffix.length);
      const projectPath = normalizeExtractedProjectPath(rawProjectPath, trimmed);
      const agentFolder = suffix.slice(0, -"/skills".length);
      const projectName = projectPath === "/" ? "/" : (projectPath.split(/[\\/]/).filter(Boolean).at(-1) ?? projectPath);
      return {
        projectKey: normalizeProjectKey(projectPath),
        projectName,
        projectPath,
        agentFolder,
        sourceLabel: skillSourceLabel(skill.source),
        skill,
      };
    }
  }

  const match = trimmed.match(/^(.*)[\\/](\.[^\\/]+)[\\/]skills$/i);
  if (match && match[2]) {
    const projectPath = normalizeExtractedProjectPath(match[1] ?? "", trimmed);
    const agentFolder = match[2];
    const projectName = projectPath === "/" ? "/" : (projectPath.split(/[\\/]/).filter(Boolean).at(-1) ?? projectPath);
    return {
      projectKey: normalizeProjectKey(projectPath),
      projectName,
      projectPath,
      agentFolder,
      sourceLabel: skillSourceLabel(skill.source),
      skill,
    };
  }
  const parts = trimmed.split(/[\\/]/).filter(Boolean);
  const projectName = parts.at(-2) ?? parts.at(-1) ?? trimmed;
  return {
    projectKey: normalizeProjectKey(trimmed),
    projectName,
    projectPath: trimmed,
    agentFolder: skillSourceLabel(skill.source),
    sourceLabel: skillSourceLabel(skill.source),
    skill,
  };
}

function projectNameFromSkill(skill: InstalledSkill): string | null {
  return projectRefFromSkill(skill)?.projectName ?? null;
}

function sortAgentNames(names: Iterable<string>): string[] {
  return [...new Set(names)].sort((left, right) => {
    const leftIndex = CANONICAL_AGENT_ORDER.indexOf(left);
    const rightIndex = CANONICAL_AGENT_ORDER.indexOf(right);
    if (leftIndex !== -1 && rightIndex !== -1) return leftIndex - rightIndex;
    if (leftIndex !== -1) return -1;
    if (rightIndex !== -1) return 1;
    return left.localeCompare(right);
  });
}

function userGlobalAgentNames(entry: LocalEntry): string[] {
  const names: string[] = [];
  if (entry.home.kind === "library") {
    for (const installation of entry.home.skill.installations) {
      if (installation.state === "installed") names.push(TARGET_NAMES[installation.target]);
    }
  }
  for (const place of entry.places) {
    if (
      place.kind === "agent"
      && !place.skill.source.endsWith("-project")
      && !isReadonlySystemSource(place.skill.source)
    ) {
      names.push(skillSourceLabel(place.skill.source));
    }
  }
  return sortAgentNames(names);
}

function systemGlobalAgentNames(entry: LocalEntry): string[] {
  const names: string[] = [];
  for (const place of entry.places) {
    if (place.kind === "agent" && isReadonlySystemSource(place.skill.source)) {
      names.push(skillSourceLabel(place.skill.source));
    }
  }
  return [...new Set(names)].sort((left, right) => left.localeCompare(right));
}

function findCloudPlace(entry: LocalEntry): Extract<Place, { kind: "cloud" }> | null {
  for (const place of entry.places) {
    if (place.kind === "cloud") return place;
  }
  return null;
}

function isUserGloballyActive(entry: LocalEntry): boolean {
  return userGlobalAgentNames(entry).length > 0;
}

function isSystemGlobalOnly(entry: LocalEntry): boolean {
  return !isUserGloballyActive(entry) && entry.home.kind !== "library" && systemGlobalAgentNames(entry).length > 0;
}

function isLibraryInactive(entry: LocalEntry): boolean {
  return entry.home.kind === "library" && !isUserGloballyActive(entry);
}

function isCloudGlobalOnly(entry: LocalEntry): boolean {
  return entry.home.kind !== "library"
    && !isUserGloballyActive(entry)
    && !isSystemGlobalOnly(entry)
    && findCloudPlace(entry) !== null;
}

function hasGlobalPresence(entry: LocalEntry): boolean {
  return entry.home.kind === "library"
    || isUserGloballyActive(entry)
    || isSystemGlobalOnly(entry)
    || isCloudGlobalOnly(entry);
}

function disambiguateProjectDisplayNames(
  groups: ReadonlyArray<{ projectKey: string; projectName: string; projectPath: string }>,
): Map<string, string> {
  const depthByKey = new Map<string, number>();
  const segmentsByKey = new Map<string, string[]>();
  for (const group of groups) {
    depthByKey.set(group.projectKey, 1);
    segmentsByKey.set(group.projectKey, group.projectPath.split(/[\\/]/).filter(Boolean));
  }

  const labelFor = (group: { projectKey: string; projectName: string }): string => {
    const segments = segmentsByKey.get(group.projectKey) ?? [];
    if (segments.length === 0) return group.projectName;
    const depth = depthByKey.get(group.projectKey) ?? 1;
    return segments.slice(-depth).join("/");
  };

  let changed = true;
  while (changed) {
    changed = false;
    const collisions = new Map<string, Array<{ projectKey: string; projectName: string }>>();
    for (const group of groups) {
      const label = labelFor(group);
      const list = collisions.get(label) ?? [];
      list.push(group);
      collisions.set(label, list);
    }
    for (const collided of collisions.values()) {
      if (collided.length <= 1) continue;
      for (const group of collided) {
        const segments = segmentsByKey.get(group.projectKey) ?? [];
        const currentDepth = depthByKey.get(group.projectKey) ?? 1;
        if (currentDepth < segments.length) {
          depthByKey.set(group.projectKey, currentDepth + 1);
          changed = true;
        }
      }
    }
  }

  const result = new Map<string, string>();
  for (const group of groups) {
    result.set(group.projectKey, labelFor(group));
  }
  return result;
}

function buildProjectGroups(entries: LocalEntry[]): ProjectGroup[] {
  const groupsByKey = new Map<string, {
    projectKey: string;
    projectName: string;
    projectPath: string;
    itemsByKey: Map<string, { entry: LocalEntry; agentFolders: Set<string> }>;
  }>();

  for (const entry of entries) {
    for (const ref of entry.projectRefs) {
      let group = groupsByKey.get(ref.projectKey);
      if (!group) {
        group = {
          projectKey: ref.projectKey,
          projectName: ref.projectName,
          projectPath: ref.projectPath,
          itemsByKey: new Map(),
        };
        groupsByKey.set(ref.projectKey, group);
      }
      let item = group.itemsByKey.get(entry.key);
      if (!item) {
        item = { entry, agentFolders: new Set() };
        group.itemsByKey.set(entry.key, item);
      }
      item.agentFolders.add(ref.agentFolder);
    }
  }

  const rawGroups = [...groupsByKey.values()];
  const displayNames = disambiguateProjectDisplayNames(rawGroups);

  return rawGroups
    .map((group): ProjectGroup => {
      const items = [...group.itemsByKey.values()]
        .map((item) => ({
          entry: item.entry,
          agentFolders: [...item.agentFolders].sort((left, right) => left.localeCompare(right)),
        }))
        .sort((left, right) => left.entry.name.localeCompare(right.entry.name));
      return {
        projectKey: group.projectKey,
        displayName: displayNames.get(group.projectKey) ?? group.projectName,
        projectPath: group.projectPath,
        items,
      };
    })
    .sort((left, right) => left.displayName.localeCompare(right.displayName));
}

function matchesGlobalSearch(entry: LocalEntry, needle: string): boolean {
  return [
    entry.name,
    entry.description,
    ...userGlobalAgentNames(entry),
    ...systemGlobalAgentNames(entry),
  ].some((text) => text.toLowerCase().includes(needle));
}

function buildFilteredProjectGroups(entries: LocalEntry[], needle: string): ProjectGroup[] {
  if (!needle) return buildProjectGroups(entries);
  const filteredEntries: LocalEntry[] = [];
  for (const entry of entries) {
    const entryMatches = entry.name.toLowerCase().includes(needle)
      || entry.description.toLowerCase().includes(needle);
    const matchingRefs = entryMatches
      ? entry.projectRefs
      : entry.projectRefs.filter((ref) =>
        [ref.projectName, ref.projectPath, ref.agentFolder, ref.sourceLabel]
          .some((text) => text.toLowerCase().includes(needle)),
      );
    if (matchingRefs.length > 0) {
      filteredEntries.push({ ...entry, projectRefs: matchingRefs });
    }
  }
  return buildProjectGroups(filteredEntries);
}

function placePriority(place: Place): number {
  if (place.kind === "library") return 0;
  if (place.kind === "agent" && !place.skill.source.endsWith("-project") && !isReadonlySystemSource(place.skill.source)) return 1;
  if (place.kind === "agent" && isReadonlySystemSource(place.skill.source)) return 2;
  if (place.kind === "agent") return 3;
  return 4;
}

function buildLocalEntries(library: ManagedSkill[], agents: InstalledSkill[], cloud: RemoteSkillGroup[]): LocalEntry[] {
  const entries: LocalEntry[] = [];
  const aliasToEntry = new Map<string, LocalEntry>();

  const registerAliases = (entry: LocalEntry, aliases: string[]) => {
    for (const alias of aliases) {
      const normalized = normalizeSkillKey(alias);
      if (normalized && !aliasToEntry.has(normalized)) aliasToEntry.set(normalized, entry);
    }
  };

  const add = (
    name: string,
    description: string,
    place: Place,
    aliases: string[],
    projectRef: ProjectSkillRef | null = null,
  ) => {
    const normalizedAliases = aliases.map(normalizeSkillKey).filter(Boolean);
    const primaryKey = normalizedAliases[0] ?? normalizeSkillKey(name);
    let existing: LocalEntry | undefined;
    for (const alias of normalizedAliases) {
      existing = aliasToEntry.get(alias);
      if (existing) break;
    }

    if (!existing) {
      const created: LocalEntry = {
        key: primaryKey,
        name,
        description,
        home: place,
        places: [place],
        projectLabels: projectRef ? [projectRef.projectName] : [],
        projectRefs: projectRef ? [projectRef] : [],
      };
      entries.push(created);
      registerAliases(created, normalizedAliases);
      return;
    }

    // Skip exact same-path duplicate copies.
    const samePlace = existing.places.some((candidate) =>
      candidate.kind === place.kind
      && (candidate.kind === "library" || candidate.kind === "agent")
      && (place.kind === "library" || place.kind === "agent")
      && normalizeProjectKey(candidate.skill.path) === normalizeProjectKey(place.skill.path),
    );
    if (!samePlace) existing.places.push(place);
    if (projectRef) {
      const sameProjectRef = existing.projectRefs.some((candidate) =>
        normalizeProjectKey(candidate.skill.path) === normalizeProjectKey(projectRef.skill.path),
      );
      if (!sameProjectRef) existing.projectRefs.push(projectRef);
      if (!existing.projectLabels.includes(projectRef.projectName)) {
        existing.projectLabels.push(projectRef.projectName);
      }
    }
    if (placePriority(place) < placePriority(existing.home)) {
      existing.home = place;
      existing.name = name;
      existing.description = description || existing.description;
    } else if (!existing.description) {
      existing.description = description;
    }
    registerAliases(existing, normalizedAliases);
  };

  for (const skill of library) {
    add(
      skill.name,
      skill.description,
      { kind: "library", skill },
      [skill.name, skill.managedId, folderBasename(skill.directoryPath)],
    );
  }
  for (const skill of agents) {
    const projectRef = projectRefFromSkill(skill);
    add(
      skill.name,
      skill.description,
      { kind: "agent", skill },
      [skill.name, folderBasename(skill.directoryPath)],
      projectRef,
    );
  }
  for (const group of cloud) {
    add(group.name, group.description, { kind: "cloud", group }, [group.name]);
  }
  return entries.sort((left, right) => left.name.localeCompare(right.name));
}

function partitionInstallations(installations: ManagedSkillInstallation[]): {
  primary: ManagedSkillInstallation[];
  overflow: ManagedSkillInstallation[];
} {
  const primary: ManagedSkillInstallation[] = [];
  const overflow: ManagedSkillInstallation[] = [];
  for (const installation of installations) {
    if (installation.state === "installed" || installation.state === "conflict" || installation.detected !== false) {
      primary.push(installation);
    } else {
      overflow.push(installation);
    }
  }
  if (primary.length === 0) {
    const fallback = installations.filter((item) => DEFAULT_PRIMARY_TARGETS.includes(item.target));
    const rest = installations.filter((item) => !DEFAULT_PRIMARY_TARGETS.includes(item.target));
    return { primary: fallback.length ? fallback : installations, overflow: fallback.length ? rest : [] };
  }
  return { primary, overflow };
}

export function SkillsPage({
  snapshot, syncSnapshot, loading, feedback, localSnapshot, localLoading, localError, language, revealLabel,
  onRefresh, onEnsureLocalLoaded, onRefreshLoadedLocal, onRefreshLocal, onUpload, onInstallRemote, onFetchVersion,
  onRefreshRemote, onCopySetupSql, onOpenSqlEditor, onCopyPath, onReveal, onDelete, evalBadgeCounts, onNavigateToEval,
  initialDiscoveryOpen, onInitialDiscoveryConsumed, onOpenTeamSpace, teamApi = window.sessionSearch.teamWorkspace,
}: {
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
  evalBadgeCounts?: { skill: string; low: number; medium: number }[];
  onNavigateToEval?: (skillName: string) => void;
  initialDiscoveryOpen?: boolean;
  onInitialDiscoveryConsumed?: () => void;
  onOpenTeamSpace?: () => void;
  teamApi?: TeamWorkspaceApi;
}): ReactElement {
  const l = (en: string, zh: string) => localize(language, en, zh);
  const [query, setQuery] = useState("");
  const [view, setView] = useState<SkillsView>(initialDiscoveryOpen ? "discover" : "mine");
  const [mineScope, setMineScope] = useState<MineScope>("global");
  const [globalFilter, setGlobalFilter] = useState<GlobalFilter>("all");
  const [projectFilter, setProjectFilter] = useState<string>("all");
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [selectedProjectKey, setSelectedProjectKey] = useState<string | null>(null);
  const [selectedTeamKey, setSelectedTeamKey] = useState<string | null>(null);
  const [pendingManagedId, setPendingManagedId] = useState<string | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [targetSkill, setTargetSkill] = useState<ManagedSkill | null>(null);
  const [confirmingDelete, setConfirmingDelete] = useState<InstalledSkill | null>(null);
  const [showSyncSetup, setShowSyncSetup] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ kind: "status" | "alert"; text: string; action?: { label: string; run(): void } } | null>(null);
  const [teamRefresh, setTeamRefresh] = useState(0);
  const [teamPreview, setTeamPreview] = useState<{ key: string; value: TeamPreview | null; error: string | null } | null>(null);
  const [packageFiles, setPackageFiles] = useState<{ path: string; files: SkillPackageFileEntry[] } | null>(null);
  const [activeFile, setActiveFile] = useState("SKILL.md");
  const [loadedFile, setLoadedFile] = useState<{ skillPath: string; file: SkillPackageFileContent | null; error: string | null } | null>(null);
  const [editing, setEditing] = useState(false);
  const [editDraft, setEditDraft] = useState("");
  const team = useTeamCatalogs(teamApi, teamRefresh);
  const refreshedOnMount = useRef(false);
  const autoScopedToProjectRef = useRef(false);

  useEffect(() => {
    onEnsureLocalLoaded();
    if (refreshedOnMount.current) return;
    refreshedOnMount.current = true;
    onRefreshLoadedLocal();
  }, [onEnsureLocalLoaded, onRefreshLoadedLocal]);

  useEffect(() => {
    if (!initialDiscoveryOpen) return;
    setView("discover");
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
  const localEntries = useMemo(
    () => buildLocalEntries(library, localSnapshot?.skills ?? [], cloud),
    [library, localSnapshot, cloud],
  );
  const connectedTeams = useMemo(() => (team.teams ?? []).map((entry) => entry.team), [team.teams]);
  const teamSkills = useMemo<TeamSkillItem[]>(() => {
    const items: TeamSkillItem[] = [];
    for (const { team: t, catalog } of team.teams ?? []) {
      for (const skill of catalog.assets?.skills ?? []) {
        items.push({ key: `${t.id}:${skill.id}`, team: t, id: skill.id, description: skill.description ?? "" });
      }
    }
    return items.sort((left, right) => left.team.name.localeCompare(right.team.name) || left.id.localeCompare(right.id));
  }, [team.teams]);

  const findings = useMemo(
    () => new Map((evalBadgeCounts ?? []).map((item) => [item.skill.trim().toLowerCase(), item.low + item.medium])),
    [evalBadgeCounts],
  );

  // Detected targets on this machine (derived from any managed Skill snapshot, falling back to modern defaults).
  const detectedTargets = useMemo<SkillInstallTarget[]>(() => {
    const sample = library[0]?.installations;
    if (!sample) return DEFAULT_PRIMARY_TARGETS;
    const { primary } = partitionInstallations(sample);
    return primary.map((item) => item.target);
  }, [library]);

  const allKnownTargets = useMemo<SkillInstallTarget[]>(() => {
    const sample = library[0]?.installations;
    return sample ? sample.map((item) => item.target) : DEFAULT_PRIMARY_TARGETS;
  }, [library]);

  useEffect(() => {
    if (!pendingManagedId) return;
    const entry = localEntries.find((item) => item.home.kind === "library" && item.home.skill.managedId === pendingManagedId);
    if (entry) {
      setView("mine");
      setMineScope("global");
      setGlobalFilter("all");
      setQuery("");
      setSelectedKey(entry.key);
      setSelectedProjectKey(null);
      setPendingManagedId(null);
    }
  }, [localEntries, pendingManagedId]);

  const hasTeamTab = connectedTeams.length > 0;
  const activeView: SkillsView = view === "team" && !hasTeamTab ? "mine" : view;

  const globalEntries = useMemo(() => localEntries.filter(hasGlobalPresence), [localEntries]);
  const projectEntries = useMemo(() => localEntries.filter((entry) => entry.projectRefs.length > 0), [localEntries]);
  const allProjectGroups = useMemo(() => buildProjectGroups(projectEntries), [projectEntries]);
  const projectDisplayByKey = useMemo(
    () => new Map(allProjectGroups.map((group) => [group.projectKey, group.displayName])),
    [allProjectGroups],
  );

  const hasProjectScope = projectEntries.length > 0;
  // Auto-select Projects once on initial load when only project-level Skills exist,
  // while still letting the user click Global (0) explicitly afterwards.
  useEffect(() => {
    if (!autoScopedToProjectRef.current && globalEntries.length === 0 && hasProjectScope) {
      autoScopedToProjectRef.current = true;
      setMineScope("project");
    } else if (globalEntries.length > 0) {
      autoScopedToProjectRef.current = true;
    }
  }, [globalEntries.length, hasProjectScope]);

  useEffect(() => {
    if (!hasProjectScope && mineScope === "project") {
      setMineScope("global");
    }
  }, [hasProjectScope, mineScope]);

  const effectiveScope: MineScope = mineScope === "project" && !hasProjectScope ? "global" : mineScope;

  const globalFilterChips = useMemo(() => {
    const chips: Array<{ key: GlobalFilter; label: string; count: number }> = [
      { key: "all", label: l("All", "全部"), count: globalEntries.length },
    ];
    const agentCounts = new Map<string, number>();
    let inactiveCount = 0;
    let systemCount = 0;
    let cloudCount = 0;
    for (const entry of globalEntries) {
      if (isCloudGlobalOnly(entry)) {
        cloudCount += 1;
        continue;
      }
      const agents = userGlobalAgentNames(entry);
      if (agents.length > 0) {
        for (const agent of agents) {
          agentCounts.set(agent, (agentCounts.get(agent) ?? 0) + 1);
        }
      } else if (isLibraryInactive(entry)) {
        inactiveCount += 1;
      } else if (isSystemGlobalOnly(entry)) {
        systemCount += 1;
      }
    }
    for (const agent of sortAgentNames(agentCounts.keys())) {
      const count = agentCounts.get(agent) ?? 0;
      if (count > 0) chips.push({ key: `agent:${agent}`, label: agent, count });
    }
    if (inactiveCount > 0) chips.push({ key: "inactive", label: l("Not enabled", "未启用"), count: inactiveCount });
    if (systemCount > 0) chips.push({ key: "system", label: l("System", "系统/插件"), count: systemCount });
    if (cloudCount > 0) chips.push({ key: "cloud", label: l("Cloud", "云端"), count: cloudCount });
    return chips;
  }, [globalEntries, language]);

  const activeGlobalFilter: GlobalFilter =
    globalFilter === "all" || globalFilterChips.some((chip) => chip.key === globalFilter)
      ? globalFilter
      : "all";
  const activeProjectFilter =
    projectFilter === "all" || allProjectGroups.some((group) => group.projectKey === projectFilter)
      ? projectFilter
      : "all";

  // Clear stale filter selections once their bucket disappears so they cannot snap back later.
  useEffect(() => {
    if (globalFilter !== "all" && activeGlobalFilter === "all") {
      setGlobalFilter("all");
    }
  }, [globalFilter, activeGlobalFilter]);

  useEffect(() => {
    if (projectFilter !== "all" && activeProjectFilter === "all") {
      setProjectFilter("all");
    }
  }, [projectFilter, activeProjectFilter]);

  const needle = query.trim().toLowerCase();

  const searchGlobalEntries = useMemo(
    () => (needle ? globalEntries.filter((entry) => matchesGlobalSearch(entry, needle)) : []),
    [globalEntries, needle],
  );
  const searchProjectGroups = useMemo(
    () => (needle ? buildFilteredProjectGroups(projectEntries, needle) : []),
    [projectEntries, needle],
  );

  const shownGlobalEntries = useMemo(() => {
    if (activeGlobalFilter === "all") return globalEntries;
    if (activeGlobalFilter === "inactive") return globalEntries.filter(isLibraryInactive);
    if (activeGlobalFilter === "system") return globalEntries.filter(isSystemGlobalOnly);
    if (activeGlobalFilter === "cloud") return globalEntries.filter(isCloudGlobalOnly);
    const agentName = activeGlobalFilter.slice("agent:".length);
    return globalEntries.filter((entry) => userGlobalAgentNames(entry).includes(agentName));
  }, [globalEntries, activeGlobalFilter]);

  const globalActiveEntries = useMemo(
    () => shownGlobalEntries.filter((entry) => !isCloudGlobalOnly(entry) && isUserGloballyActive(entry)),
    [shownGlobalEntries],
  );
  const globalInactiveEntries = useMemo(
    () => shownGlobalEntries.filter(isLibraryInactive),
    [shownGlobalEntries],
  );
  const globalSystemEntries = useMemo(
    () => shownGlobalEntries.filter(isSystemGlobalOnly),
    [shownGlobalEntries],
  );
  const globalCloudEntries = useMemo(
    () => shownGlobalEntries.filter(isCloudGlobalOnly),
    [shownGlobalEntries],
  );

  const shownProjectGroups = useMemo(
    () => (activeProjectFilter === "all"
      ? allProjectGroups
      : allProjectGroups.filter((group) => group.projectKey === activeProjectFilter)),
    [allProjectGroups, activeProjectFilter],
  );

  const visibleLocalEntries = useMemo(() => {
    if (needle) {
      const seen = new Set<string>();
      const ordered: LocalEntry[] = [];
      for (const entry of searchGlobalEntries) {
        if (!seen.has(entry.key)) {
          seen.add(entry.key);
          ordered.push(entry);
        }
      }
      for (const group of searchProjectGroups) {
        for (const item of group.items) {
          if (!seen.has(item.entry.key)) {
            seen.add(item.entry.key);
            ordered.push(item.entry);
          }
        }
      }
      return ordered;
    }
    if (effectiveScope === "global") {
      return [...globalActiveEntries, ...globalInactiveEntries, ...globalSystemEntries, ...globalCloudEntries];
    }
    const seen = new Set<string>();
    const ordered: LocalEntry[] = [];
    for (const group of shownProjectGroups) {
      for (const item of group.items) {
        if (!seen.has(item.entry.key)) {
          seen.add(item.entry.key);
          ordered.push(item.entry);
        }
      }
    }
    return ordered;
  }, [
    needle,
    searchGlobalEntries,
    searchProjectGroups,
    effectiveScope,
    globalActiveEntries,
    globalInactiveEntries,
    globalSystemEntries,
    globalCloudEntries,
    shownProjectGroups,
  ]);

  const shownTeamSkills = useMemo(() => {
    if (!needle) return teamSkills;
    return teamSkills.filter((item) =>
      item.id.toLowerCase().includes(needle)
      || item.description.toLowerCase().includes(needle)
      || item.team.name.toLowerCase().includes(needle),
    );
  }, [teamSkills, needle]);

  const currentLocal = visibleLocalEntries.find((entry) => entry.key === selectedKey) ?? visibleLocalEntries[0] ?? null;
  const currentTeamSkill = shownTeamSkills.find((item) => item.key === selectedTeamKey) ?? shownTeamSkills[0] ?? null;

  const activeProjectSelectionKey = useMemo(() => {
    if (!currentLocal) return null;
    if (!needle && effectiveScope === "global") return null;
    const activeGroups = needle ? searchProjectGroups : shownProjectGroups;
    if (
      selectedProjectKey !== null
      && activeGroups.some((group) =>
        group.projectKey === selectedProjectKey
        && group.items.some((item) => item.entry.key === currentLocal.key),
      )
    ) {
      return selectedProjectKey;
    }
    if (needle && searchGlobalEntries.some((entry) => entry.key === currentLocal.key)) {
      return null;
    }
    return activeGroups.find((group) => group.items.some((item) => item.entry.key === currentLocal.key))?.projectKey ?? null;
  }, [currentLocal, needle, effectiveScope, selectedProjectKey, searchGlobalEntries, searchProjectGroups, shownProjectGroups]);

  const selectedProjectGroup = useMemo(
    () => (activeProjectSelectionKey
      ? allProjectGroups.find((group) => group.projectKey === activeProjectSelectionKey) ?? null
      : null),
    [activeProjectSelectionKey, allProjectGroups],
  );

  const selectedPlace: Place | null = useMemo(() => {
    if (!currentLocal) return null;
    if (activeProjectSelectionKey !== null) {
      const ref = currentLocal.projectRefs.find((candidate) => candidate.projectKey === activeProjectSelectionKey);
      if (ref) return { kind: "agent", skill: ref.skill };
    }
    if (isCloudGlobalOnly(currentLocal)) {
      const cloudPlace = findCloudPlace(currentLocal);
      if (cloudPlace) return cloudPlace;
    }
    return currentLocal.home;
  }, [currentLocal, activeProjectSelectionKey]);

  // Load file list for the currently displayed Skill copy (global or selected project copy).
  const currentSkillPath = activeView === "mine" && selectedPlace && (selectedPlace.kind === "library" || selectedPlace.kind === "agent")
    ? selectedPlace.skill.path
    : null;

  useEffect(() => {
    setActiveFile("SKILL.md");
    setLoadedFile(null);
    setEditing(false);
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
    if (activeView !== "team" || !currentTeamSkill) return;
    let active = true;
    const key = currentTeamSkill.key;
    setTeamPreview({ key, value: null, error: null });
    teamApi.request({
      action: "skill-preview",
      scope: { teamId: currentTeamSkill.team.id, repository: currentTeamSkill.team.repository },
      id: currentTeamSkill.id,
    }).then(
      (reply) => {
        if (!active) return;
        setTeamPreview(reply.ok && reply.data.kind === "skill-preview"
          ? { key, value: reply.data.value, error: null }
          : { key, value: null, error: reply.ok ? l("Could not open this Skill.", "无法打开这个 Skill。") : reply.error.message });
      },
      () => { if (active) setTeamPreview({ key, value: null, error: l("Could not open this Skill.", "无法打开这个 Skill。") }); },
    );
    return () => { active = false; };
  }, [activeView, currentTeamSkill, teamApi]);

  async function openTeamFile(item: TeamSkillItem, file: string) {
    const key = item.key;
    setTeamPreview({ key, value: null, error: null });
    try {
      const reply = await teamApi.request({
        action: "skill-preview",
        scope: { teamId: item.team.id, repository: item.team.repository },
        id: item.id,
        file,
      });
      setTeamPreview(reply.ok && reply.data.kind === "skill-preview"
        ? { key, value: reply.data.value, error: null }
        : { key, value: null, error: reply.ok ? l("Could not open this file.", "无法打开该文件。") : reply.error.message });
    } catch {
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
  }

  function libraryChanged(managedId: string) {
    setPendingManagedId(managedId);
    onRefresh();
    void onRefreshLocal();
  }

  async function updateTargets(skill: ManagedSkill, targets: SkillInstallTarget[], forceTargets: SkillInstallTarget[]) {
    const result = await window.sessionSearch.updateManagedSkillTargets(skill.managedId, targets, forceTargets);
    onRefresh();
    void onRefreshLocal();
    setNotice(result.retainedBackupPaths?.length
      ? { kind: "alert", text: l(`Updated ${skill.name}, but backups were kept: ${result.retainedBackupPaths.join(", ")}`, `已更新 ${skill.name} 的启用状态，但保留了备份：${result.retainedBackupPaths.join("、")}`) }
      : { kind: "status", text: targets.length ? l(`Updated ${skill.name} targets.`, `已更新 ${skill.name} 的 Agent 启用状态。`) : l(`Disabled ${skill.name} in all agents.`, `已停用 ${skill.name} 在所有 Agent 中的分发。`) });
  }

  async function toggleSingleTarget(skill: ManagedSkill, target: SkillInstallTarget) {
    const currentInstalled = skill.installations
      .filter((installation) => installation.state === "installed")
      .map((installation) => installation.target);
    const nextTargets = currentInstalled.includes(target)
      ? currentInstalled.filter((item) => item !== target)
      : [...currentInstalled, target];
    await run(async () => {
      await updateTargets(skill, nextTargets, []);
    });
  }

  async function adoptLocal(skill: InstalledSkill, toggleTarget?: SkillInstallTarget) {
    if (window.sessionSearch.adoptLocalSkill) {
      const result = await window.sessionSearch.adoptLocalSkill(skill.path, toggleTarget);
      libraryChanged(result.managedId);
      return toggleTarget
        ? l(`Updated ${skill.name} for ${TARGET_NAMES[toggleTarget]}.`, `已为 ${skill.name} 更新 ${TARGET_NAMES[toggleTarget]} 的启用状态。`)
        : l(`Managed ${skill.name} in AgentRecall.`, `已将 ${skill.name} 纳入统一托管。`);
    }
    const [result] = await window.sessionSearch.importLocalSkills([skill.path]);
    if (!result?.managedId) throw new Error(l("The Skill could not be imported.", "Skill 未能加入 Skill 库。"));
    libraryChanged(result.managedId);
    return l(`Added ${skill.name} to the Skill library.`, `已把 ${skill.name} 加入 Skill 库。`);
  }

  async function shareSkillToTeam(targetTeam: Team, place: Extract<Place, { kind: "library" | "agent" }>) {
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
      text: reply.data.kind === "complete" ? reply.data.message : l(`Installed “${item.id}” to My Skills.`, `已将「${item.id}」安装到我的 Skills。`),
      action: {
        label: l("Open in My Skills", "前往我的 Skills 启用"),
        run: () => {
          setPendingManagedId(item.id);
          setView("mine");
          setMineScope("global");
          setGlobalFilter("all");
          setQuery("");
          setSelectedProjectKey(null);
        },
      },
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

  async function saveInlineEdit(skill: ManagedSkill) {
    if (!window.sessionSearch.updateManagedSkillFile) return;
    await run(async () => {
      const saved = await window.sessionSearch.updateManagedSkillFile(skill.managedId, activeFile, editDraft);
      setEditing(false);
      if (activeFile !== "SKILL.md") {
        setLoadedFile({ skillPath: skill.path, file: saved, error: null });
      }
      onRefresh();
      return l(`Saved ${activeFile}.`, `已保存 ${activeFile}。`);
    });
  }

  async function confirmDelete(skill: InstalledSkill) {
    setConfirmingDelete(null);
    await run(async () => {
      await onDelete(skill);
      if (!isManagedSkill(skill)) await onRefreshLocal();
    });
  }

  function formatProjectSummary(labels: string[]): string {
    if (labels.length === 0) return "";
    if (labels.length === 1) return l(`Project · ${labels[0]}`, `项目 · ${labels[0]}`);
    return l(`Projects · ${labels[0]} +${labels.length - 1}`, `项目 · ${labels[0]} 等 ${labels.length} 个`);
  }

  function isGroupCollapsed(groupKey: string, defaultCollapsed = false): boolean {
    return collapsedGroups[groupKey] ?? defaultCollapsed;
  }

  function toggleGroup(groupKey: string, defaultCollapsed = false): void {
    setCollapsedGroups((current) => ({
      ...current,
      [groupKey]: !(current[groupKey] ?? defaultCollapsed),
    }));
  }

  function globalMeta(entry: LocalEntry): string {
    const userAgents = userGlobalAgentNames(entry);
    if (userAgents.length > 0) return userAgents.join(" · ");
    if (entry.home.kind === "library") {
      return entry.home.skill.origin.kind === "builtin"
        ? l("Built-in · Not enabled", "内置 · 未启用")
        : l("In library · Not enabled", "库中未启用");
    }
    if (isSystemGlobalOnly(entry)) {
      return `${systemGlobalAgentNames(entry).join(" · ")} · ${l("Read-only", "只读")}`;
    }
    return l("Cloud backup", "云端备份");
  }

  const renderGlobalItem = (entry: LocalEntry) => {
    const count = findings.get(entry.key) ?? 0;
    const icon = isCloudGlobalOnly(entry) ? <Cloud size={13} />
      : isSystemGlobalOnly(entry) ? <Shield size={13} />
      : <Package size={13} />;
    return (
      <CatalogItem
        key={entry.key}
        title={entry.name}
        meta={globalMeta(entry)}
        icon={icon}
        selected={currentLocal?.key === entry.key && activeProjectSelectionKey === null}
        onSelect={() => {
          setSelectedKey(entry.key);
          setSelectedProjectKey(null);
          setNotice(null);
          setConfirmingDelete(null);
        }}
        trailing={count > 0 ? <Badge tone="warning">{l(`${count} findings`, `${count} 个发现`)}</Badge> : undefined}
      />
    );
  };

  const renderProjectItem = (projectKey: string, entry: LocalEntry, agentFolders: string[]) => {
    const count = findings.get(entry.key) ?? 0;
    const alsoGlobal = hasGlobalPresence(entry);
    const trailing = count > 0 || alsoGlobal ? (
      <>
        {count > 0 ? <Badge tone="warning">{l(`${count} findings`, `${count} 个发现`)}</Badge> : null}
        {alsoGlobal ? <Badge tone="accent">{l("Global", "全局已有")}</Badge> : null}
      </>
    ) : undefined;
    return (
      <CatalogItem
        key={`${projectKey}:${entry.key}`}
        title={entry.name}
        meta={agentFolders.join(" · ")}
        icon={<FolderCode size={13} />}
        selected={currentLocal?.key === entry.key && activeProjectSelectionKey === projectKey}
        onSelect={() => {
          setSelectedKey(entry.key);
          setSelectedProjectKey(projectKey);
          setNotice(null);
          setConfirmingDelete(null);
        }}
        trailing={trailing}
      />
    );
  };

  const renderOtherLocations = (entry: LocalEntry, displayedPath: string | null) => {
    const normalizedDisplayed = displayedPath?.toLowerCase() ?? null;
    const extras = entry.places.filter((place) =>
      (place.kind === "agent" || place.kind === "library")
      && place.skill.path.toLowerCase() !== normalizedDisplayed,
    );
    if (extras.length === 0) return null;
    return (
      <section className="catalog-section">
        <h4>{l("Also found in", "其他副本位置")}</h4>
        <ul className="catalog-locations">
          {extras.map((place, index) => {
            if (place.kind !== "agent" && place.kind !== "library") return null;
            const proj = place.kind === "agent" ? projectNameFromSkill(place.skill) : null;
            const label = proj
              ? l(`Project · ${proj}`, `项目 · ${proj}`)
              : place.kind === "library"
                ? l("Skill library", "Skill 库")
                : skillSourceLabel(place.skill.source);
            return (
              <li key={index}>
                <span><strong>{label}</strong></span>
                <code>{place.skill.directoryPath}</code>
                <IconButton size="sm" label={revealLabel} icon={<FolderOpen size={14} />} onClick={() => onReveal(place.skill.path)} />
              </li>
            );
          })}
        </ul>
      </section>
    );
  };

  const renderShareButton = (place: Extract<Place, { kind: "library" | "agent" }>) => {
    if (connectedTeams.length === 0) return null;
    if (connectedTeams.length === 1) {
      const onlyTeam = connectedTeams[0]!;
      return (
        <Button
          size="sm"
          icon={<Share2 size={14} />}
          disabled={busy}
          onClick={() => void run(() => shareSkillToTeam(onlyTeam, place))}
        >
          {l("Share to team", "分享到团队")}
        </Button>
      );
    }
    return (
      <MenuButton
        label={l("Share to team", "分享到团队")}
        text={l("Share to team", "分享到团队")}
        icon={<Share2 size={14} />}
        className={buttonClass("secondary", "sm")}
        disabled={busy}
        items={connectedTeams.map((targetTeam) => ({
          key: targetTeam.id,
          label: targetTeam.name,
          onSelect: () => void run(() => shareSkillToTeam(targetTeam, place)),
        }))}
      />
    );
  };

  const noticeLine = notice ? (
    <Notice kind={notice.kind === "alert" ? "error" : "success"} className="skill-notice-bar">
      <span>{notice.text}</span>
      {notice.action ? (
        <Button size="sm" variant="secondary" onClick={notice.action.run}>{notice.action.label}</Button>
      ) : null}
    </Notice>
  ) : null;

  const deleteConfirm = (skill: InstalledSkill) => {
    if (confirmingDelete?.path !== skill.path) return null;
    const projectName = projectNameFromSkill(skill);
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
    const fileError = activeFile !== "SKILL.md" && loadedFile?.skillPath === skill.path ? loadedFile.error : null;
    const isLoadingFile = activeFile !== "SKILL.md" && loadedFile?.skillPath === skill.path && !loadedFile.file && !loadedFile.error;

    return (
      <section className="catalog-section">
        <div className="skill-content-header">
          {files.length > 1 ? (
            <SkillFileTabs
              files={files}
              activeFile={activeFile}
              ariaLabel={l("Skill files", "Skill 文件")}
              language={language}
              onSelect={(filePath) => { setActiveFile(filePath); setEditing(false); }}
            />
          ) : (
            <h4>{activeFile}</h4>
          )}
          {managed && !isBinary && !isLoadingFile && !fileError && typeof window.sessionSearch.updateManagedSkillFile === "function" ? (
            editing ? (
              <div className="skill-inline-editor-actions">
                <Button size="sm" icon={<X size={13} />} disabled={busy} onClick={() => setEditing(false)}>
                  {l("Cancel", "取消")}
                </Button>
                <Button size="sm" variant="primary" icon={<Save size={13} />} disabled={busy} onClick={() => void saveInlineEdit(managed)}>
                  {l("Save", "保存")}
                </Button>
              </div>
            ) : (
              <Button
                size="sm"
                variant="ghost"
                icon={<Pencil size={13} />}
                onClick={() => { setEditDraft(currentText); setEditing(true); }}
              >
                {l("Edit", "编辑")}
              </Button>
            )
          ) : null}
        </div>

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
      </section>
    );
  };

  let mineDetail: ReactNode;
  if (!currentLocal || !selectedPlace) {
    mineDetail = (
      <EmptyState
        title={loading || localLoading ? l("Looking for Skills…", "正在扫描本机 Skills…") : l("No Skills yet", "还没有 Skill")}
        description={l("Browse skills.sh in Discover, import a local folder, or author your first Skill.", "去「发现市场」搜索 skills.sh、导入本地目录，或新建你的第一个 Skill。")}
        action={
          <div className="skill-empty-actions">
            <Button variant="primary" icon={<Plus size={14} />} onClick={() => setCreateOpen(true)}>{l("New Skill", "新建 Skill")}</Button>
            <Button icon={<Download size={14} />} onClick={() => setView("discover")}>{l("Browse Discover", "逛逛发现市场")}</Button>
          </div>
        }
      />
    );
  } else if (selectedPlace.kind === "library") {
    const skill = selectedPlace.skill;
    const { primary: primaryInstallations, overflow: overflowInstallations } = partitionInstallations(skill.installations);
    const installedNames = skill.installations
      .filter((installation) => installation.state === "installed")
      .map((installation) => TARGET_NAMES[installation.target]);
    const activeGlobalAgents = userGlobalAgentNames(currentLocal);
    const hasUnmanagedGlobalCopy = installedNames.length === 0 && activeGlobalAgents.length > 0;
    const distinctProjectNames = [
      ...new Set(currentLocal.projectRefs.map((ref) => projectDisplayByKey.get(ref.projectKey) ?? ref.projectName)),
    ];
    const hasConflict = skill.installations.some((installation) => installation.state === "conflict");
    const count = findings.get(currentLocal.key) ?? 0;
    const cloudSyncVisible = cloudConfigured || showSyncSetup;
    const more: MenuItem[] = [
      { key: "reveal", label: revealLabel, icon: <FolderOpen size={14} />, onSelect: () => onReveal(skill.path) },
      { key: "copy", label: l("Copy path", "复制路径"), icon: <Copy size={14} />, onSelect: () => onCopyPath(skill.path) },
      ...(hasConflict ? [{ key: "resolve", label: l("Resolve conflicts…", "处理路径冲突…"), icon: <AlertTriangle size={14} />, onSelect: () => setTargetSkill(skill) }] : []),
      ...(onNavigateToEval ? [{ key: "eval", label: count ? l(`View ${count} findings in Eval`, `在 Eval 查看 ${count} 个发现`) : l("Evaluate in Eval", "在 Eval 中评测"), onSelect: () => onNavigateToEval(skill.name) }] : []),
      ...(!cloudSyncVisible ? [{ key: "cloud-sync", label: l("Personal cloud sync…", "个人云端同步…"), icon: <Cloud size={14} />, onSelect: () => setShowSyncSetup(true) }] : []),
      { key: "delete", label: l("Delete Skill", "删除 Skill"), icon: <Trash2 size={14} />, danger: true, onSelect: () => setConfirmingDelete(skill) },
    ];

    mineDetail = (
      <CatalogDetail
        title={skill.name}
        subtitle={skill.description}
        facts={[
          {
            label: l("Scope", "作用域"),
            value: installedNames.length
              ? l("Global · Active", "全局 · 已启用")
              : hasUnmanagedGlobalCopy
                ? l("Global · Unmanaged copy", "全局 · 未托管副本")
                : l("Global · Not enabled", "全局 · 未启用"),
          },
          {
            label: l("Source", "来源"),
            value: skill.origin.kind === "builtin" ? l("Built-in", "内置")
              : skill.origin.kind === "skills-sh" ? "skills.sh"
              : skill.origin.kind === "remote" ? l("Cloud", "云端")
              : skill.origin.label || l("Local", "本机"),
          },
          {
            label: l("Active in", "生效于"),
            value: installedNames.length
              ? installedNames.join("、")
              : hasUnmanagedGlobalCopy
                ? l(`${activeGlobalAgents.join(", ")} (unmanaged)`, `${activeGlobalAgents.join("、")}（未托管）`)
                : l("Not enabled", "未启用"),
          },
          ...(distinctProjectNames.length > 0 ? [{ label: l("Projects", "所在项目"), value: distinctProjectNames.join("、") }] : []),
          ...(skill.usageCount ? [{ label: l("Used", "调用次数"), value: l(`${skill.usageCount} times`, `${skill.usageCount} 次`) }] : []),
        ]}
        actions={
          <>
            {renderShareButton(selectedPlace)}
            <Button size="sm" icon={<ExternalLink size={14} />} onClick={() => void openExternalEditor(skill.path)}>
              {l("Open", "打开")}
            </Button>
            <MenuButton label={l("More actions", "更多操作")} icon={<MoreHorizontal size={15} />} className={buttonClass("secondary", "sm", true)} items={more} />
          </>
        }
      >
        {noticeLine}
        {deleteConfirm(skill)}
        {skill.installations.length > 0 ? (
          <section className="catalog-section">
            <h4>{l("Enable in coding agents", "在 Coding Agent 中启用")}</h4>
            <div className="skill-agent-matrix" role="group" aria-label={l("Agent distribution", "安装到 Agent")}>
              {primaryInstallations.map((installation) => {
                const isInstalled = installation.state === "installed";
                const isConflict = installation.state === "conflict";
                const label = TARGET_NAMES[installation.target];
                return (
                  <button
                    key={installation.target}
                    type="button"
                    className={`skill-agent-pill${isInstalled ? " is-installed" : ""}${isConflict ? " is-conflict" : ""}`}
                    aria-pressed={isConflict ? undefined : isInstalled}
                    disabled={busy}
                    title={isConflict
                      ? l(`${label}: Path conflict. Click to resolve.`, `${label}：路径冲突，点击处理。`)
                      : installation.path}
                    onClick={() => {
                      if (isConflict) {
                        setTargetSkill(skill);
                        return;
                      }
                      void toggleSingleTarget(skill, installation.target);
                    }}
                  >
                    {isConflict ? <AlertTriangle size={12} /> : isInstalled ? <Check size={12} /> : <Plus size={12} />}
                    <span>{label}</span>
                    {isConflict ? <small>{l("Conflict", "冲突")}</small> : null}
                  </button>
                );
              })}
              {overflowInstallations.length > 0 ? (
                <MenuButton
                  label={l("More agents", "更多 Agent")}
                  text={l(`+${overflowInstallations.length} more`, `+${overflowInstallations.length} 更多`)}
                  className="skill-agent-pill skill-agent-pill-more"
                  disabled={busy}
                  items={overflowInstallations.map((installation) => ({
                    key: installation.target,
                    label: TARGET_NAMES[installation.target],
                    onSelect: () => void toggleSingleTarget(skill, installation.target),
                  }))}
                />
              ) : null}
            </div>
          </section>
        ) : null}
        {cloudSyncVisible ? (
          <SkillSyncPanel
            skill={skill}
            entry={buildUnifiedSkillEntries(snapshot, syncSnapshot).find((entry) => entry.local?.path === skill.path) ?? null}
            remoteOnlyGroups={cloud}
            snapshot={syncSnapshot}
            busy={busy || loading}
            language={language}
            onUpload={(target, force) => onUpload(target, force)}
            onInstallRemote={onInstallRemote}
            onFetchVersion={onFetchVersion}
            onRefresh={onRefreshRemote}
            onCopySetupSql={onCopySetupSql}
            onOpenSqlEditor={onOpenSqlEditor}
          />
        ) : null}
        {renderOtherLocations(currentLocal, skill.path)}
        {renderSkillContent(skill, skill)}
      </CatalogDetail>
    );
  } else if (selectedPlace.kind === "agent") {
    const skill = selectedPlace.skill;
    const ownTarget = installTargetForSkillSource(skill.source);
    const isProjectCopy = skill.source.endsWith("-project");
    const isReadonlySystem = isReadonlySystemSource(skill.source);
    const hasGlobalCopy = hasGlobalPresence(currentLocal);
    const canAutoAdopt = ownTarget !== null && !isProjectCopy;
    const primaryAgentTargets = detectedTargets.includes(ownTarget as SkillInstallTarget)
      ? detectedTargets
      : (ownTarget ? [ownTarget, ...detectedTargets] : detectedTargets);
    const overflowAgentTargets = allKnownTargets.filter((target) => !primaryAgentTargets.includes(target));
    const projectDisplayLabel = selectedProjectGroup?.displayName ?? projectNameFromSkill(skill);
    const more: MenuItem[] = [
      { key: "reveal", label: revealLabel, icon: <FolderOpen size={14} />, onSelect: () => onReveal(skill.path) },
      { key: "copy", label: l("Copy path", "复制路径"), icon: <Copy size={14} />, onSelect: () => onCopyPath(skill.path) },
      ...(isReadonlySystem ? [] : [{ key: "delete", label: isProjectCopy ? l("Delete from project", "从项目中删除") : l("Delete from the agent", "从 Agent 中删除"), icon: <Trash2 size={14} />, danger: true, onSelect: () => setConfirmingDelete(skill) }]),
    ];

    mineDetail = (
      <CatalogDetail
        title={skill.name}
        subtitle={skill.description}
        facts={[
          {
            label: l("Scope", "作用域"),
            value: isProjectCopy
              ? l("Project", "项目级")
              : isReadonlySystem
                ? l("Global · Read-only", "全局 · 系统/插件只读")
                : l("Global · Active", "全局 · 已启用"),
          },
          {
            label: l("Location", "所在位置"),
            value: isProjectCopy
              ? (projectDisplayLabel ? l(`Project · ${projectDisplayLabel}`, `项目 · ${projectDisplayLabel}`) : formatProjectSummary(currentLocal.projectLabels))
              : skillSourceLabel(skill.source),
          },
          { label: l("Folder", "目录"), value: skill.directoryPath },
        ]}
        actions={
          <>
            {isProjectCopy && hasGlobalCopy ? (
              <Button
                size="sm"
                onClick={() => {
                  setMineScope("global");
                  setSelectedProjectKey(null);
                  setQuery("");
                  setNotice(null);
                  setConfirmingDelete(null);
                }}
              >
                {l("View global copy", "查看全局版本")}
              </Button>
            ) : isProjectCopy ? (
              <Button size="sm" variant="primary" icon={<Download size={14} />} disabled={busy} onClick={() => void run(() => adoptLocal(skill))}>
                {l("Copy to global library", "复制到全局库")}
              </Button>
            ) : null}
            {canAutoAdopt ? renderShareButton(selectedPlace) : null}
            <Button size="sm" icon={<ExternalLink size={14} />} onClick={() => void openExternalEditor(skill.path)}>
              {l("Open", "打开")}
            </Button>
            <MenuButton label={l("More actions", "更多操作")} icon={<MoreHorizontal size={15} />} className={buttonClass("secondary", "sm", true)} items={more} />
          </>
        }
      >
        {noticeLine}
        {deleteConfirm(skill)}
        {canAutoAdopt ? (
          <section className="catalog-section">
            <h4>{l("Enable in coding agents", "在 Coding Agent 中启用")}</h4>
            <div className="skill-agent-matrix" role="group" aria-label={l("Agent distribution", "安装到 Agent")}>
              {primaryAgentTargets.map((target) => {
                const active = target === ownTarget;
                const label = TARGET_NAMES[target];
                return (
                  <button
                    key={target}
                    type="button"
                    className={`skill-agent-pill${active ? " is-installed" : ""}`}
                    aria-pressed={active}
                    disabled={busy}
                    onClick={() => void run(() => adoptLocal(skill, target))}
                  >
                    {active ? <Check size={12} /> : <Plus size={12} />}
                    <span>{label}</span>
                  </button>
                );
              })}
              {overflowAgentTargets.length > 0 ? (
                <MenuButton
                  label={l("More agents", "更多 Agent")}
                  text={l(`+${overflowAgentTargets.length} more`, `+${overflowAgentTargets.length} 更多`)}
                  className="skill-agent-pill skill-agent-pill-more"
                  disabled={busy}
                  items={overflowAgentTargets.map((target) => ({
                    key: target,
                    label: TARGET_NAMES[target],
                    onSelect: () => void run(() => adoptLocal(skill, target)),
                  }))}
                />
              ) : null}
            </div>
          </section>
        ) : null}
        {renderOtherLocations(currentLocal, skill.path)}
        {renderSkillContent(skill, null)}
      </CatalogDetail>
    );
  } else {
    mineDetail = (
      <div className="catalog-detail skills-cloud-detail">
        <CloudSkillDetail
          group={selectedPlace.group}
          busy={busy || loading}
          language={language}
          onInstall={onInstallRemote}
          onFetchVersion={onFetchVersion}
        />
      </div>
    );
  }

  let teamDetail: ReactNode;
  if (!currentTeamSkill) {
    teamDetail = (
      <EmptyState
        title={l("No team Skills", "团队还没有共享 Skill")}
        description={l("Share any Skill from My Skills or Pull updates in Team Space.", "可以从「我的 Skills」一键分享，或在团队空间拉取最新 Skills。")}
        action={onOpenTeamSpace ? <Button icon={<Users size={14} />} onClick={onOpenTeamSpace}>{l("Open Team Space", "前往团队空间")}</Button> : undefined}
      />
    );
  } else {
    const loaded = teamPreview?.key === currentTeamSkill.key ? teamPreview : null;
    const alreadyLocal = library.some((item) => item.managedId.toLowerCase() === currentTeamSkill.id.toLowerCase() || item.name.toLowerCase() === currentTeamSkill.id.toLowerCase());
    teamDetail = (
      <CatalogDetail
        title={currentTeamSkill.id}
        subtitle={currentTeamSkill.description}
        facts={[
          { label: l("Team", "所属团队"), value: currentTeamSkill.team.name },
          ...(loaded?.value ? [{ label: l("Files", "文件数"), value: String(loaded.value.files.length) }] : []),
          ...(alreadyLocal ? [{ label: l("Local status", "本机状态"), value: l("Installed in My Skills", "已在我的 Skills 中") }] : []),
        ]}
        actions={
          <>
            <Button size="sm" variant="primary" icon={<Download size={14} />} disabled={busy} onClick={() => void run(() => copyTeamSkillToLocal(currentTeamSkill))}>
              {alreadyLocal ? l("Sync to My Skills", "更新到我的 Skills") : l("Install locally", "安装到本机")}
            </Button>
            {onOpenTeamSpace ? (
              <Button size="sm" icon={<Users size={14} />} onClick={onOpenTeamSpace}>
                {l("Open Team Space", "去团队空间")}
              </Button>
            ) : null}
          </>
        }
      >
        {noticeLine}
        {loaded?.error ? <Notice kind="error">{loaded.error}</Notice> : null}
        {loaded?.value ? (
          <section className="catalog-section">
            {loaded.value.files.length > 1 ? (
              <SkillFileTabs
                files={loaded.value.files}
                activeFile={loaded.value.file}
                ariaLabel={l("Team Skill files", "团队 Skill 文件")}
                language={language}
                onSelect={(filePath) => void openTeamFile(currentTeamSkill, filePath)}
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
        ) : !loaded?.error ? (
          <p className="catalog-detail-status">{l("Loading SKILL.md…", "正在读取 SKILL.md…")}</p>
        ) : null}
      </CatalogDetail>
    );
  }

  const teamNames = [...new Set(shownTeamSkills.map((item) => item.team.name))];
  const viewOptions: Array<{ value: SkillsView; label: string; count?: number }> = [
    { value: "mine", label: l("My Skills", "我的 Skills"), count: localEntries.length },
    ...(hasTeamTab ? [{ value: "team" as const, label: l("Team", "团队 Skills"), count: teamSkills.length }] : []),
    { value: "discover", label: l("Discover", "发现市场") },
  ];

  const addMenuItems: MenuItem[] = [
    { key: "new", label: l("New Skill…", "新建 Skill…"), icon: <Plus size={14} />, onSelect: () => setCreateOpen(true) },
    ...(typeof window.sessionSearch.importSkillFolder === "function"
      ? [{ key: "folder", label: l("Import local folder…", "从本地目录导入…"), icon: <FolderInput size={14} />, onSelect: () => void importFromFolder() }]
      : []),
  ];

  const metaSummary = [
    l(`${globalEntries.length} global`, `全局 ${globalEntries.length}`),
    hasProjectScope
      ? l(
          `${projectEntries.length} project (${allProjectGroups.length})`,
          `${allProjectGroups.length} 个项目 · ${projectEntries.length} 个`,
        )
      : null,
    hasTeamTab ? l(`${teamSkills.length} team`, `团队 ${teamSkills.length}`) : null,
  ].filter(Boolean).join(" · ");

  const allProjectsCollapsed = allProjectGroups.length > 0
    && allProjectGroups.every((group, index) => isGroupCollapsed(`project:${group.projectKey}`, allProjectGroups.length > 3 && index > 0));

  function toggleAllProjectGroups(): void {
    const nextCollapsed = !allProjectsCollapsed;
    setCollapsedGroups((current) => {
      const next = { ...current };
      for (const group of allProjectGroups) {
        next[`project:${group.projectKey}`] = nextCollapsed;
      }
      return next;
    });
  }

  return (
    <CatalogPage
      title="Skills"
      meta={metaSummary}
      search={activeView !== "discover" ? (
        <CatalogSearch
          value={query}
          onChange={setQuery}
          label={l("Search Skills", "搜索 Skill")}
          placeholder={l("Search names, agents or projects", "搜索名称、Agent 或项目")}
        />
      ) : undefined}
      actions={
        <>
          <Segmented<SkillsView>
            label={l("Skills view", "Skill 视图")}
            value={activeView}
            onChange={(next) => { setView(next); setNotice(null); setConfirmingDelete(null); }}
            options={viewOptions}
          />
          <MenuButton
            label={l("Add Skill", "添加 Skill")}
            text={l("Add", "新建")}
            icon={<Plus size={14} />}
            className={buttonClass("secondary", "sm")}
            items={addMenuItems}
          />
          <IconButton label={l("Look again", "重新扫描")} icon={<RefreshCw size={15} />} disabled={loading} onClick={refreshAll} />
        </>
      }
    >
      {feedback ? <Notice kind={feedback.kind} className="catalog-error">{feedback.message}</Notice> : null}
      {localError ? <Notice kind="error" className="catalog-error">{localError}</Notice> : null}
      {team.problems.map((problem) => (
        <Notice key={problem.team} kind="error" className="catalog-error">
          {problem.team ? `${problem.team}: ` : ""}{problem.message}
        </Notice>
      ))}

      {activeView === "discover" ? (
        <SkillDiscoveryPane
          language={language}
          availableTargets={detectedTargets}
          targetLabels={TARGET_NAMES}
          onImported={(managedId, installedTargets) => {
            libraryChanged(managedId);
            setNotice({
              kind: "status",
              text: installedTargets.length
                ? l(`Installed to ${installedTargets.map((t) => TARGET_NAMES[t]).join(", ")}.`, `已安装并启用到 ${installedTargets.map((t) => TARGET_NAMES[t]).join("、")}。`)
                : l("Added to My Skills.", "已加入我的 Skills。"),
            });
          }}
          onCreateNew={() => setCreateOpen(true)}
          onImportFolder={() => void importFromFolder()}
        />
      ) : activeView === "team" ? (
        <ResizableSplit className="catalog-split" label={l("Resize the list", "调整列表宽度")} storageKey="agent-recall-skills-pane.v2" initialWidth={272} minWidth={210} maxWidth={380}>
          <div className="catalog-list" aria-label={l("Team Skills", "团队 Skill 列表")}>
            {teamNames.map((name) => {
              const items = shownTeamSkills.filter((item) => item.team.name === name);
              return (
                <CatalogGroup key={`team:${name}`} title={name} count={items.length}>
                  {items.map((item) => {
                    const installedLocally = library.some((skill) => skill.managedId.toLowerCase() === item.id.toLowerCase() || skill.name.toLowerCase() === item.id.toLowerCase());
                    return (
                      <CatalogItem
                        key={item.key}
                        title={item.id}
                        meta={item.description || l("Team Skill", "团队 Skill")}
                        icon={<Users size={13} />}
                        selected={currentTeamSkill?.key === item.key}
                        onSelect={() => { setSelectedTeamKey(item.key); setNotice(null); }}
                        trailing={installedLocally ? <Badge tone="accent">{l("Local", "本机已有")}</Badge> : undefined}
                      />
                    );
                  })}
                </CatalogGroup>
              );
            })}
            {shownTeamSkills.length === 0 ? (
              <p className="catalog-list-empty">{needle ? l("Nothing matches.", "没有匹配的团队 Skill。") : l("No team Skills yet.", "团队还没有共享 Skill。")}</p>
            ) : null}
          </div>
          <div className="catalog-detail-pane">{teamDetail}</div>
        </ResizableSplit>
      ) : (
        <ResizableSplit className="catalog-split" label={l("Resize the list", "调整列表宽度")} storageKey="agent-recall-skills-pane.v2" initialWidth={288} minWidth={220} maxWidth={400}>
          <div className="catalog-list" aria-label={l("Skills", "Skill 列表")}>
            {(hasProjectScope || needle || (effectiveScope === "global" && globalFilterChips.length > 2) || effectiveScope === "project") ? (
              <div className="skill-sidebar-controls">
                {hasProjectScope ? (
                  <div className="skill-scope-switch" role="tablist" aria-label={l("Skill scope", "Skill 作用域")}>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={effectiveScope === "global"}
                      onClick={() => {
                        setMineScope("global");
                        setSelectedProjectKey(null);
                        setQuery("");
                        setNotice(null);
                        setConfirmingDelete(null);
                      }}
                    >
                      <span>{l("Global", "全局")}</span>
                      <small>{globalEntries.length}</small>
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={effectiveScope === "project"}
                      onClick={() => {
                        setMineScope("project");
                        setSelectedProjectKey(null);
                        setQuery("");
                        setNotice(null);
                        setConfirmingDelete(null);
                      }}
                    >
                      <span>{l("Projects", "项目级")}</span>
                      <small>{projectEntries.length}</small>
                    </button>
                  </div>
                ) : null}

                {needle ? (
                  <p className="skill-search-scope-hint">
                    {l(
                      `Searching Global & Projects · ${visibleLocalEntries.length} matches`,
                      `跨全局与项目搜索 · 找到 ${visibleLocalEntries.length} 个`,
                    )}
                  </p>
                ) : effectiveScope === "global" ? (
                  globalFilterChips.length > 2 ? (
                    <div className="skill-filter-bar" role="group" aria-label={l("Filter global Skills", "筛选全局 Skill")}>
                      {globalFilterChips.map((chip) => (
                        <button
                          key={chip.key}
                          type="button"
                          aria-pressed={activeGlobalFilter === chip.key}
                          onClick={() => {
                            setGlobalFilter(chip.key);
                            setSelectedProjectKey(null);
                            setNotice(null);
                            setConfirmingDelete(null);
                          }}
                        >
                          {chip.label} <span>{chip.count}</span>
                        </button>
                      ))}
                    </div>
                  ) : null
                ) : (
                  <div className="skill-project-toolbar">
                    <select
                      className="skill-project-select"
                      aria-label={l("Filter by project", "按项目筛选")}
                      value={activeProjectFilter}
                      onChange={(event) => {
                        const next = event.currentTarget.value;
                        setProjectFilter(next);
                        setSelectedProjectKey(next === "all" ? null : next);
                        setNotice(null);
                        setConfirmingDelete(null);
                      }}
                    >
                      <option value="all">
                        {l(
                          `All projects (${allProjectGroups.length})`,
                          `全部项目（${allProjectGroups.length} 个）`,
                        )}
                      </option>
                      {allProjectGroups.map((group) => (
                        <option key={group.projectKey} value={group.projectKey}>
                          {`${group.displayName} (${group.items.length})`}
                        </option>
                      ))}
                    </select>
                    {allProjectGroups.length > 1 && activeProjectFilter === "all" ? (
                      <button
                        type="button"
                        className="skill-collapse-btn"
                        onClick={toggleAllProjectGroups}
                      >
                        {allProjectsCollapsed ? l("Expand all", "展开全部") : l("Collapse all", "收起全部")}
                      </button>
                    ) : null}
                  </div>
                )}
              </div>
            ) : null}

            {needle ? (
              <>
                {searchGlobalEntries.length ? (
                  <CatalogGroup title={l("Global", "全局")} count={searchGlobalEntries.length}>
                    {searchGlobalEntries.map(renderGlobalItem)}
                  </CatalogGroup>
                ) : null}
                {searchProjectGroups.map((group) => (
                  <CatalogGroup
                    key={`search-project:${group.projectKey}`}
                    title={l(`Project · ${group.displayName}`, `项目 · ${group.displayName}`)}
                    hint={group.projectPath}
                    count={group.items.length}
                    icon={<FolderCode size={13} />}
                  >
                    {group.items.map(({ entry, agentFolders }) => renderProjectItem(group.projectKey, entry, agentFolders))}
                  </CatalogGroup>
                ))}
              </>
            ) : effectiveScope === "global" ? (
              <>
                {globalActiveEntries.length ? (
                  <CatalogGroup
                    title={l("Active in agents", "已启用")}
                    count={globalActiveEntries.length}
                    collapsed={isGroupCollapsed("global:active")}
                    onToggle={() => toggleGroup("global:active")}
                  >
                    {globalActiveEntries.map(renderGlobalItem)}
                  </CatalogGroup>
                ) : null}
                {globalInactiveEntries.length ? (
                  <CatalogGroup
                    title={l("In library (not enabled)", "库中未启用")}
                    count={globalInactiveEntries.length}
                    collapsed={isGroupCollapsed("global:inactive")}
                    onToggle={() => toggleGroup("global:inactive")}
                  >
                    {globalInactiveEntries.map(renderGlobalItem)}
                  </CatalogGroup>
                ) : null}
                {globalSystemEntries.length ? (
                  <CatalogGroup
                    title={l("System & plugins", "系统与插件自带")}
                    hint={l("Bundled read-only Skills from coding agents and plugins", "来自编码工具或插件的内置只读 Skill")}
                    count={globalSystemEntries.length}
                    collapsed={isGroupCollapsed("global:system")}
                    onToggle={() => toggleGroup("global:system")}
                  >
                    {globalSystemEntries.map(renderGlobalItem)}
                  </CatalogGroup>
                ) : null}
                {globalCloudEntries.length ? (
                  <CatalogGroup
                    title={l("Cloud backup", "云端备份")}
                    count={globalCloudEntries.length}
                    collapsed={isGroupCollapsed("global:cloud")}
                    onToggle={() => toggleGroup("global:cloud")}
                  >
                    {globalCloudEntries.map(renderGlobalItem)}
                  </CatalogGroup>
                ) : null}
              </>
            ) : (
              shownProjectGroups.map((group, index) => {
                const defaultCollapsed = activeProjectFilter === "all" && allProjectGroups.length > 3 && index > 0;
                const groupKey = `project:${group.projectKey}`;
                return (
                  <CatalogGroup
                    key={groupKey}
                    title={group.displayName}
                    hint={group.projectPath}
                    count={group.items.length}
                    icon={<FolderCode size={13} />}
                    collapsed={activeProjectFilter === "all" ? isGroupCollapsed(groupKey, defaultCollapsed) : false}
                    onToggle={activeProjectFilter === "all" ? () => toggleGroup(groupKey, defaultCollapsed) : undefined}
                  >
                    {group.items.map(({ entry, agentFolders }) => renderProjectItem(group.projectKey, entry, agentFolders))}
                  </CatalogGroup>
                );
              })
            )}

            {visibleLocalEntries.length === 0 && !loading && !localLoading ? (
              <p className="catalog-list-empty">
                {needle ? l("Nothing matches.", "没有匹配的 Skill。") : l("No Skills in this filter.", "此筛选下没有 Skill。")}
              </p>
            ) : null}
          </div>
          <div className="catalog-detail-pane">{mineDetail}</div>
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
              await updateTargets(targetSkill, targets, forceTargets);
              setTargetSkill(null);
            } finally {
              setBusy(false);
            }
          }}
        />
      ) : null}

      <SkillCreateDialog
        open={createOpen}
        language={language}
        availableTargets={detectedTargets}
        targetLabels={TARGET_NAMES}
        onClose={() => setCreateOpen(false)}
        onCreated={(managedId, installedTargets) => {
          libraryChanged(managedId);
          setNotice({
            kind: "status",
            text: installedTargets.length
              ? l(`Created “${managedId}” and enabled in ${installedTargets.map((t) => TARGET_NAMES[t]).join(", ")}.`, `已创建「${managedId}」并启用到 ${installedTargets.map((t) => TARGET_NAMES[t]).join("、")}。`)
              : l(`Created “${managedId}”.`, `已创建「${managedId}」。`),
          });
        }}
      />
    </CatalogPage>
  );
}
