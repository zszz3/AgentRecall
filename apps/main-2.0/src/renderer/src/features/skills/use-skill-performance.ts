import { useCallback, useEffect, useState } from "react";

import type { SkillTriggerLink } from "../../../../core/session-store";
import type {
  SkillPerformanceDetail,
  SkillPerformanceOverview,
  SkillPerformanceOverviewItem,
} from "../../../../shared/ipc/skills";

export interface SkillPerformance {
  overview: SkillPerformanceOverview | null;
  skills: SkillPerformanceOverviewItem[];
  /** The chosen skill, or the first one until a choice matches a listed skill. */
  selected: SkillPerformanceOverviewItem | null;
  detail: SkillPerformanceDetail | null;
  triggers: SkillTriggerLink[] | null;
  loading: boolean;
  error: string | null;
  refresh(): Promise<void>;
  selectSkill(skill: string): void;
}

/**
 * Session-derived trigger statistics for the Skill page's performance view.
 *
 * Loads only while `enabled`, so the usage refresh runs when the view is first
 * opened rather than whenever the Skill page mounts.
 */
export function useSkillPerformance({ enabled }: { enabled: boolean }): SkillPerformance {
  const [overview, setOverview] = useState<SkillPerformanceOverview | null>(null);
  const [selectedSkill, setSelectedSkill] = useState<string | null>(null);
  const [detail, setDetail] = useState<SkillPerformanceDetail | null>(null);
  const [triggers, setTriggers] = useState<SkillTriggerLink[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      await window.sessionSearch.refreshSkillUsage();
      setOverview(await window.sessionSearch.getSkillPerformanceOverview());
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!enabled || overview) return;
    void refresh();
    // Load once per mount; later refreshes are explicit.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, refresh]);

  const skills = overview?.skills ?? [];
  const selected = skills.find((item) => skillKey(item.skill) === selectedSkill) ?? skills[0] ?? null;

  useEffect(() => {
    if (!enabled || !selected) {
      setDetail(null);
      setTriggers(null);
      return;
    }
    let cancelled = false;
    setDetail(null);
    setTriggers(null);
    void (async () => {
      try {
        const [nextDetail, nextTriggers] = await Promise.all([
          window.sessionSearch.getSkillPerformanceDetail(selected.skill),
          window.sessionSearch.listSkillTriggers({ skill: selected.skill, limit: 50 }),
        ]);
        if (cancelled) return;
        setDetail(nextDetail);
        setTriggers(nextTriggers);
      } catch (cause) {
        if (!cancelled) setError(cause instanceof Error ? cause.message : String(cause));
      }
    })();
    return () => {
      cancelled = true;
    };
    // selected object identity changes on every refresh; key on the name.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, selected?.skill]);

  return {
    overview,
    skills,
    selected,
    detail,
    triggers,
    loading,
    error,
    refresh,
    selectSkill: (skill) => setSelectedSkill(skillKey(skill)),
  };
}

function skillKey(skill: string): string {
  return skill.trim().toLowerCase();
}
