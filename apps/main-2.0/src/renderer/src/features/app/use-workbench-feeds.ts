import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { McpServerDefinition } from "../../../../automation/contracts";
import type { AgentModelImport } from "../../../../core/agent-model-config";
import type { InstalledSkill, InstalledSkillsSnapshot } from "../../../../core/skill-manager";
import type { ExperienceCardStatus } from "../../../../shared/ipc/experience-cards";
import type { IslandSnapshot } from "../../../../shared/ipc/island";
import type { GatewaySnapshot } from "../../../../shared/ipc/model-gateway";
import type { SavedProvider } from "../../../../shared/ipc/providers";
import type { PoolAccountQuotaSnapshot } from "../../../../shared/ipc/quota";
import type { AppPage } from "../../components/app-navigation";

export interface EvalFindingCount {
  skill: string;
  low: number;
  medium: number;
}

export interface WorkbenchFeeds {
  gatewaySnapshot: GatewaySnapshot | null;
  /** Message of the failed initial snapshot read; cleared when any snapshot arrives. */
  gatewaySnapshotError: string | null;
  gatewayBuiltInModelLabel: string | null;
  islandSnapshot: IslandSnapshot | null;
  workbenchMcpServers: McpServerDefinition[] | null;
  workbenchSkills: InstalledSkill[] | null;
  workbenchSkillsSnapshot: InstalledSkillsSnapshot | null;
  savedProviders: SavedProvider[] | null;
  modelImports: AgentModelImport[] | null;
  poolQuotas: PoolAccountQuotaSnapshot | null;
  poolQuotaLoading: boolean;
  refreshPoolQuotas: () => Promise<void>;
  experienceCardStatus: ExperienceCardStatus | null;
  evalFindingCounts: EvalFindingCount[];
}

function skillsSignature(snapshot: InstalledSkillsSnapshot | null | undefined): string | null {
  if (!snapshot || snapshot.scannedAt === 0) return null;
  return snapshot.skills
    .map((skill) => `${skill.name}\0${skill.path}\0${skill.usageCount ?? 0}`)
    .sort()
    .join("\n");
}

export function useWorkbenchFeeds(options: {
  activePage: AppPage;
  listMcpServers: () => Promise<McpServerDefinition[]>;
  evalEnabled: boolean;
  skillsSnapshot: InstalledSkillsSnapshot;
}): WorkbenchFeeds {
  const { activePage, listMcpServers, evalEnabled, skillsSnapshot } = options;
  const [workbenchMcpServers, setWorkbenchMcpServers] = useState<McpServerDefinition[] | null>(null);
  const [workbenchSkillsSnapshot, setWorkbenchSkillsSnapshot] = useState<InstalledSkillsSnapshot | null>(null);
  const [islandSnapshot, setIslandSnapshot] = useState<IslandSnapshot | null>(null);
  const [gatewaySnapshot, setGatewaySnapshot] = useState<GatewaySnapshot | null>(null);
  const [gatewaySnapshotError, setGatewaySnapshotError] = useState<string | null>(null);
  const [savedProviders, setSavedProviders] = useState<SavedProvider[] | null>(null);
  const [modelImports, setModelImports] = useState<AgentModelImport[] | null>(null);
  const [poolQuotas, setPoolQuotas] = useState<PoolAccountQuotaSnapshot | null>(null);
  const [poolQuotaLoading, setPoolQuotaLoading] = useState(false);
  const [experienceCardStatus, setExperienceCardStatus] = useState<ExperienceCardStatus | null>(null);

  const refreshPoolQuotas = useCallback(async () => {
    if (!window.sessionSearch.getPoolQuotas) return;
    setPoolQuotaLoading(true);
    try {
      const [nextPool, nextSaved, nextImports] = await Promise.all([
        window.sessionSearch.getPoolQuotas(true),
        window.sessionSearch.listSavedProviders?.().catch(() => null),
        window.sessionSearch.listAgentModelImports?.().catch(() => null),
      ]);
      setPoolQuotas(nextPool);
      if (nextSaved) setSavedProviders(nextSaved);
      if (nextImports) setModelImports(nextImports.imports);
    } catch {
      // Preserve last known pool quota snapshot on transient network error.
    } finally {
      setPoolQuotaLoading(false);
    }
  }, []);
  const [evalFindingCounts, setEvalFindingCounts] = useState<EvalFindingCount[]>([]);
  const evalCountsFetchedRef = useRef(false);
  const evalCountsLastSigRef = useRef<string | null>(null);

  const workbenchSkills = useMemo(
    () => workbenchSkillsSnapshot?.skills ?? null,
    [workbenchSkillsSnapshot],
  );

  const gatewayBuiltInModelLabel = useMemo(() => {
    if (!gatewaySnapshot) return null;
    const { config } = gatewaySnapshot;
    const fallbackProvider = config.providers.find((provider) => provider.enabled);
    const target = config.agentRecallModel
      ?? config.primary
      ?? (fallbackProvider ? { providerId: fallbackProvider.id, model: fallbackProvider.defaultModel } : null);
    if (!target) return null;
    const provider = config.providers.find((item) => item.id === target.providerId);
    return provider ? `${provider.name} · ${target.model}` : target.model;
  }, [gatewaySnapshot]);

  useEffect(() => {
    let active = true;
    const offGateway = window.sessionSearch.onGatewaySnapshot?.((next) => {
      if (!active) return;
      setGatewaySnapshot(next);
      setGatewaySnapshotError(null);
    }) ?? (() => undefined);
    void window.sessionSearch.getGatewaySnapshot?.().then((snapshot) => {
      if (!active) return;
      setGatewaySnapshot(snapshot);
      setGatewaySnapshotError(null);
    }).catch((error: unknown) => {
      if (active) setGatewaySnapshotError(error instanceof Error ? error.message : String(error));
    });
    return () => {
      active = false;
      offGateway();
    };
  }, []);

  useEffect(() => {
    if (activePage !== "workbench") return;
    let active = true;
    const timers: number[] = [];
    const offIsland = window.sessionSearch.onIslandSnapshot?.((next) => {
      if (active) setIslandSnapshot(next);
    }) ?? (() => undefined);
    const offPoolQuota = window.sessionSearch.onPoolQuotaUpdated?.((next) => {
      if (active) {
        setPoolQuotas(next);
        setPoolQuotaLoading(false);
      }
    }) ?? (() => undefined);
    void window.sessionSearch.getIslandSnapshot?.().then((snapshot) => {
      if (active) setIslandSnapshot(snapshot);
    }).catch(() => undefined);
    if (window.sessionSearch.getPoolQuotas) {
      if (!poolQuotas) setPoolQuotaLoading(true);
      void window.sessionSearch.getPoolQuotas(false).then((snapshot) => {
        if (active) setPoolQuotas(snapshot);
      }).catch(() => undefined).finally(() => {
        if (active) setPoolQuotaLoading(false);
      });
    }
    const tasks: Array<() => Promise<void>> = [
      async () => {
        try {
          const servers = await listMcpServers();
          if (active) setWorkbenchMcpServers(servers);
        } catch {
          if (active) setWorkbenchMcpServers([]);
        }
      },
      async () => {
        try {
          const snapshot = await window.sessionSearch.listSkills();
          if (active) setWorkbenchSkillsSnapshot(snapshot);
        } catch {
          if (active) setWorkbenchSkillsSnapshot({ skills: [], roots: [], scannedAt: 0 });
        }
      },
      async () => {
        try {
          const nextProviders = await window.sessionSearch.listSavedProviders?.();
          if (active) setSavedProviders(nextProviders ?? []);
        } catch {
          if (active) setSavedProviders([]);
        }
      },
      async () => {
        try {
          const discovered = await window.sessionSearch.listAgentModelImports?.();
          if (active) setModelImports(discovered?.imports ?? []);
        } catch {
          if (active) setModelImports([]);
        }
      },
      async () => {
        try {
          const cardStatus = await window.sessionSearch.getExperienceCardStatus?.();
          if (active && cardStatus) setExperienceCardStatus(cardStatus);
        } catch {
          if (active) setExperienceCardStatus(null);
        }
      },
    ];
    const frameId = window.requestAnimationFrame(() => {
      tasks.forEach((task, index) => {
        timers.push(window.setTimeout(() => {
          if (active) void task();
        }, index * 50));
      });
    });
    return () => {
      active = false;
      offIsland();
      offPoolQuota();
      window.cancelAnimationFrame(frameId);
      for (const timer of timers) window.clearTimeout(timer);
    };
  }, [activePage, listMcpServers]);

  const currentSkillsSig = useMemo(
    () => skillsSignature(skillsSnapshot.scannedAt > 0 ? skillsSnapshot : workbenchSkillsSnapshot),
    [skillsSnapshot, workbenchSkillsSnapshot],
  );

  useEffect(() => {
    if (!evalEnabled) {
      evalCountsFetchedRef.current = false;
      evalCountsLastSigRef.current = null;
      setEvalFindingCounts([]);
      return;
    }
    if (evalCountsFetchedRef.current) {
      if (currentSkillsSig === null) return;
      if (evalCountsLastSigRef.current === null) {
        evalCountsLastSigRef.current = currentSkillsSig;
        return;
      }
      if (evalCountsLastSigRef.current === currentSkillsSig) return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const counts = await window.sessionSearch.getSkillEvalFindingCounts();
        if (!cancelled) {
          evalCountsFetchedRef.current = true;
          evalCountsLastSigRef.current = currentSkillsSig;
          setEvalFindingCounts(counts);
        }
      } catch {
        // Eval is opt-in; failures here are non-fatal.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [evalEnabled, currentSkillsSig]);

  return {
    gatewaySnapshot,
    gatewaySnapshotError,
    gatewayBuiltInModelLabel,
    islandSnapshot,
    workbenchMcpServers,
    workbenchSkills,
    workbenchSkillsSnapshot,
    savedProviders,
    modelImports,
    poolQuotas,
    poolQuotaLoading,
    refreshPoolQuotas,
    experienceCardStatus,
    evalFindingCounts,
  };
}
