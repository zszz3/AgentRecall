import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { McpSecretKind, McpServerDefinition } from "../../../../shared/mcp/types";
import { agentRecallAutomationService } from "../../app/services/agent-recall-service";

function createServer(): McpServerDefinition {
  const now = Date.now();
  return {
    id: `mcp-${now}`,
    name: "New MCP Server",
    transport: "stdio",
    args: [],
    env: {},
    enabled: true,
    tools: [],
    disabledTools: [],
    status: "untested",
    createdAt: now,
    updatedAt: now,
  };
}

function sortServers(items: McpServerDefinition[]): McpServerDefinition[] {
  return [...items].sort((left, right) => {
    if (Boolean(left.managed) !== Boolean(right.managed)) {
      return left.managed ? -1 : 1;
    }
    return left.name.localeCompare(right.name);
  });
}

function defaultSelectedServer(items: readonly McpServerDefinition[]): McpServerDefinition | undefined {
  return items.find((item) => !item.managed) ?? items[0];
}

function cloneServerDraft(server: McpServerDefinition | undefined): McpServerDefinition | undefined {
  return server
    ? {
        ...server,
        args: [...server.args],
        env: { ...server.env },
        tools: [...server.tools],
        disabledTools: [...(server.disabledTools ?? [])],
      }
    : undefined;
}

export function useMcpRegistry(initialServers?: readonly McpServerDefinition[] | null) {
  const initiallySeededRef = useRef(Boolean(initialServers));
  const persistedIdsRef = useRef<Set<string>>(new Set(initialServers?.map((item) => item.id) ?? []));
  const [servers, setServers] = useState<McpServerDefinition[]>(() => (initialServers ? [...initialServers] : []));
  const [selectedId, setSelectedId] = useState<string | undefined>(() =>
    initialServers ? defaultSelectedServer(initialServers)?.id : undefined,
  );
  const [draft, setDraft] = useState<McpServerDefinition | undefined>(() =>
    initialServers ? cloneServerDraft(defaultSelectedServer(initialServers)) : undefined,
  );
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState<
    "load" | "save" | "test" | "restart" | "oauth" | "secret" | "delete" | undefined
  >(() => (initialServers ? undefined : "load"));
  const [error, setError] = useState<string>();
  const selected = useMemo(
    () => servers.find((item) => item.id === selectedId),
    [servers, selectedId],
  );

  useEffect(() => {
    let active = true;
    const silent = initiallySeededRef.current;
    if (!silent) setBusy("load");
    setError(undefined);
    void (async () => {
      try {
        const items = await agentRecallAutomationService().listMcpServers();
        if (!active) return;
        persistedIdsRef.current = new Set(items.map((item) => item.id));
        setServers(items);
        setSelectedId((current) =>
          items.some((item) => item.id === current)
            ? current
            : defaultSelectedServer(items)?.id,
        );
      } catch (cause) {
        if (active) setError(cause instanceof Error ? cause.message : String(cause));
      } finally {
        if (active && !silent) setBusy(undefined);
      }
    })();
    return () => {
      active = false;
    };
  }, []);
  useEffect(() => {
    setDraft(cloneServerDraft(selected));
    setDirty(false);
  }, [selected]);

  const update = useCallback((value: McpServerDefinition) => {
    setDraft(value);
    setDirty(true);
  }, []);
  const create = useCallback((): string => {
    const value = createServer();
    setServers((items) => [...items, value]);
    setSelectedId(value.id);
    setDraft(value);
    setDirty(true);
    return value.id;
  }, []);
  const reload = useCallback(async () => {
    try {
      const items = await agentRecallAutomationService().listMcpServers();
      persistedIdsRef.current = new Set(items.map((item) => item.id));
      setServers(items);
      setSelectedId((current) =>
        items.some((item) => item.id === current)
          ? current
          : defaultSelectedServer(items)?.id,
      );
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }, []);
  const discard = useCallback(() => {
    setServers((items) => {
      const persisted = items.filter((item) => persistedIdsRef.current.has(item.id));
      if (selectedId && !persistedIdsRef.current.has(selectedId)) {
        const fallback = defaultSelectedServer(persisted);
        setSelectedId(fallback?.id);
        setDraft(cloneServerDraft(fallback));
      } else {
        const current = persisted.find((item) => item.id === selectedId);
        setDraft(cloneServerDraft(current));
      }
      return persisted;
    });
    setDirty(false);
  }, [selectedId]);
  const select = useCallback((id: string) => setSelectedId(id), []);
  const save = useCallback(
    async (next?: McpServerDefinition) => {
      const value = next ?? draft;
      if (!value?.name.trim()) return;
      setBusy("save");
      setError(undefined);
      try {
        const saved = await agentRecallAutomationService().saveMcpServer({
          ...value,
          updatedAt: Date.now(),
        });
        persistedIdsRef.current.add(saved.id);
        setServers((items) =>
          sortServers([...items.filter((item) => item.id !== saved.id), saved]),
        );
        setDraft(saved);
        setDirty(false);
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause));
      } finally {
        setBusy(undefined);
      }
    },
    [draft],
  );
  const change = useCallback(
    async (id: string, apply: (server: McpServerDefinition) => Partial<McpServerDefinition>) => {
      // Saves a switch at once. When the server is the one being edited, its
      // unsaved edits are saved with it; otherwise the stored copy changes.
      const base = draft?.id === id && dirty ? draft : servers.find((item) => item.id === id);
      if (!base?.name.trim()) return;
      setBusy("save");
      setError(undefined);
      try {
        const saved = await agentRecallAutomationService().saveMcpServer({
          ...base,
          ...apply(base),
          updatedAt: Date.now(),
        });
        setServers((items) =>
          sortServers([...items.filter((item) => item.id !== saved.id), saved]),
        );
        setDraft((current) => (current && current.id === saved.id ? saved : current));
        if (draft?.id === id) setDirty(false);
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause));
        throw cause;
      } finally {
        setBusy(undefined);
      }
    },
    [draft, dirty, servers],
  );
  const toggleServer = useCallback((id: string) => change(id, ({ enabled }) => ({ enabled: !enabled })), [change]);
  const toggleTool = useCallback((id: string, name: string) => change(id, ({ disabledTools = [] }) => ({
    disabledTools: disabledTools.includes(name) ? disabledTools.filter((tool) => tool !== name) : [...disabledTools, name],
  })), [change]);
  const test = useCallback(async () => {
    if (!draft) return;
    setBusy("test");
    setError(undefined);
    try {
      const tested = await agentRecallAutomationService().testMcpServer({
        ...draft,
        updatedAt: Date.now(),
      });
      setServers((items) =>
        sortServers([...items.filter((item) => item.id !== tested.id), tested]),
      );
      setDraft(tested);
      setDirty(false);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(undefined);
    }
  }, [draft]);
  const restart = useCallback(async () => {
    if (!draft) return;
    setBusy("restart");
    setError(undefined);
    try {
      const restarted = await agentRecallAutomationService().restartMcpServer(draft.id);
      setServers((items) =>
        sortServers([...items.filter((item) => item.id !== restarted.id), restarted]),
      );
      setDraft(restarted);
      setDirty(false);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(undefined);
    }
  }, [draft]);
  const saveSecret = useCallback(async (kind: McpSecretKind, key: string, value: string): Promise<boolean> => {
    if (!draft) return false;
    setBusy("secret");
    setError(undefined);
    try {
      const updated = await agentRecallAutomationService().setMcpSecret({
        serverId: draft.id,
        kind,
        key,
        value,
      });
      setServers((items) =>
        sortServers([...items.filter((item) => item.id !== updated.id), updated]),
      );
      setDraft((current) => (current && current.id === updated.id
        ? { ...current, secretSummary: updated.secretSummary }
        : current));
      return true;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      return false;
    } finally {
      setBusy(undefined);
    }
  }, [draft]);
  const deleteSecret = useCallback(async (kind: McpSecretKind, key: string) => {
    if (!draft) return;
    setBusy("secret");
    setError(undefined);
    try {
      const updated = await agentRecallAutomationService().deleteMcpSecret({
        serverId: draft.id,
        kind,
        key,
      });
      setServers((items) =>
        sortServers([...items.filter((item) => item.id !== updated.id), updated]),
      );
      setDraft((current) => (current && current.id === updated.id
        ? { ...current, secretSummary: updated.secretSummary }
        : current));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(undefined);
    }
  }, [draft]);
  const authorizeOAuth = useCallback(async () => {
    if (!draft) return;
    setBusy("oauth");
    setError(undefined);
    try {
      const updated = await agentRecallAutomationService().authorizeMcpOAuth(draft.id);
      setServers((items) =>
        sortServers([...items.filter((item) => item.id !== updated.id), updated]),
      );
      setDraft(updated);
      setDirty(false);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(undefined);
    }
  }, [draft]);
  const revokeOAuth = useCallback(async () => {
    if (!draft) return;
    setBusy("oauth");
    setError(undefined);
    try {
      const updated = await agentRecallAutomationService().revokeMcpOAuth(draft.id);
      setServers((items) =>
        sortServers([...items.filter((item) => item.id !== updated.id), updated]),
      );
      setDraft((current) => (current && current.id === updated.id
        ? { ...current, secretSummary: updated.secretSummary }
        : current));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(undefined);
    }
  }, [draft]);
  const remove = useCallback(async () => {
    if (!draft) return;
    setBusy("delete");
    setError(undefined);
    try {
      await agentRecallAutomationService().deleteMcpServer(draft.id);
      const next = servers.filter((item) => item.id !== draft.id);
      setServers(next);
      setSelectedId(next[0]?.id);
      setDraft(undefined);
      setDirty(false);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(undefined);
    }
  }, [draft, servers]);
  const importServers = useCallback(async (definitions: McpServerDefinition[]) => {
    const saved: McpServerDefinition[] = [];
    for (const definition of definitions) {
      const stored = await agentRecallAutomationService().saveMcpServer(definition);
      persistedIdsRef.current.add(stored.id);
      saved.push(stored);
    }
    setServers((items) => {
      const ids = new Set(saved.map((item) => item.id));
      return sortServers([...items.filter((item) => !ids.has(item.id)), ...saved]);
    });
    if (saved[0]) setSelectedId(saved[0].id);
    return saved;
  }, []);
  return {
    servers,
    draft,
    dirty,
    busy,
    error,
    create,
    select,
    update,
    save,
    toggleServer,
    toggleTool,
    test,
    restart,
    saveSecret,
    deleteSecret,
    authorizeOAuth,
    revokeOAuth,
    remove,
    reload,
    discard,
    importServers,
    setDirty,
  };
}
