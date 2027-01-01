import { net } from "electron";
import {
  isLocalCliEndpoint,
  runAiAssistantFallback,
  runAiAssistantTurn,
  type AiChatMessage,
  type FallbackSessionHit,
  type ToolExecutionResult,
} from "../../core/ai-assistant";
import type { AppSettings } from "../../core/platform";
import type { SessionStore } from "../../core/session-store";
import type { SummaryEndpoint, SummaryFetch } from "../../core/session-summarizer";
import {
  buildCodexExecEndpoint as buildCodexExecEndpointShared,
  resolveSummaryEndpointFromSettings as resolveSummaryEndpointFromSettingsShared,
} from "../../core/summary-endpoint";
import type { ProjectQueryOptions, ProjectSummary, SearchOptions, SessionSearchResult } from "../../core/types";
import type { ModelGatewayService } from "./model-gateway-service";
import type { ProviderService } from "./provider-service";
import type { RemoteSessionAccess } from "./remote-session-access";

const electronSummaryFetch: SummaryFetch = (input, init) => net.fetch(input, init);

export interface SessionAiService {
  buildCodexExecEndpoint(settings: AppSettings): SummaryEndpoint;
  resolveSummaryEndpoint(): Promise<SummaryEndpoint | null>;
  runAssistantChat(messages: AiChatMessage[]): Promise<{ reply: string; sessions: SessionSearchResult[] }>;
}

export function createSessionAiService(deps: {
  getStore: () => SessionStore;
  getGatewayService: () => ModelGatewayService | null;
  trackSummary?: (endpoint: SummaryEndpoint) => Promise<(() => Promise<void>) | undefined>;
  providerService: ProviderService;
  remoteSessionAccess: RemoteSessionAccess;
  visibleSearchOptions: (options?: SearchOptions) => SearchOptions;
  visibleProjectOptions: () => { excludeSubagents: boolean };
  listVisibleProjects: (options?: ProjectQueryOptions) => Promise<ProjectSummary[]>;
}): SessionAiService {
  const deleteTemporarySession = (sessionKey: string): void => {
    void deps.getStore().deleteSession(sessionKey).catch(() => undefined);
  };

  const buildCodexExecEndpoint = (settings: AppSettings): SummaryEndpoint =>
    buildCodexExecEndpointShared(settings, { onTemporarySession: deleteTemporarySession });

  const resolveSummaryEndpoint = async (): Promise<SummaryEndpoint | null> => {
    const gatewayRoute = await deps.getGatewayService()?.resolveAgentRecallRoute();
    if (gatewayRoute) {
      return {
        baseUrl: gatewayRoute.baseUrl,
        model: gatewayRoute.model,
        apiKey: gatewayRoute.apiKey,
        apiFormat: gatewayRoute.protocol,
        fetch: electronSummaryFetch,
      };
    }
    const settings = await deps.providerService.hydrateSettings();
    if (settings.summarySource === "custom") {
      const summaryApiConfig = await deps.providerService.resolveSummaryApiConfig(settings);
      const endpoint = resolveSummaryEndpointFromSettingsShared(
        { ...settings, summaryApiConfigMode: "custom", summaryApiConfig },
        {},
      );
      if (endpoint) return { ...endpoint, fetch: electronSummaryFetch };
      return buildCodexExecEndpointShared(settings, { onTemporarySession: deleteTemporarySession });
    }
    return resolveSummaryEndpointFromSettingsShared(settings, { onTemporarySession: deleteTemporarySession });
  };


  return {
    buildCodexExecEndpoint,
    resolveSummaryEndpoint,

    async runAssistantChat(
      messages: AiChatMessage[],
    ): Promise<{ reply: string; sessions: SessionSearchResult[] }> {
      const store = deps.getStore();
      // The assistant shares the summary provider routing. When the user picked a
      // direct API provider but left it incomplete, fall back to the local Codex
      // CLI so the assistant still works out of the box.
      const endpoint = (await resolveSummaryEndpoint())
        ?? buildCodexExecEndpoint(await deps.providerService.hydrateSettings());

      // Local CLI providers (codex exec / claude) can't do HTTP function calling.
      // Fall back to: keyword-search the store with the user's words, then let the
      // CLI write a grounded answer over the hits.
      if (isLocalCliEndpoint(endpoint)) {
        const search = async (query: string): Promise<FallbackSessionHit[]> => {
          const sessions = await store.searchSessions(deps.visibleSearchOptions({ query, limit: 12 }));
          return sessions.map((session) => ({
            sessionKey: session.sessionKey,
            title: session.displayTitle,
            source: session.source,
            project: session.projectPath,
            summary: session.aiSummary ?? session.firstQuestion ?? null,
          }));
        };
        const record = await deps.trackSummary?.(endpoint);
        const { reply, sessionKeys } = await runAiAssistantFallback(endpoint, messages, search);
        await record?.();
        const sessions = (await Promise.all(sessionKeys.map((key) => store.getSession(key))))
          .filter((session): session is SessionSearchResult => session !== null);
        return { reply, sessions };
      }

      // The model's tool calls run against the local SessionStore — the same data
      // the MCP server exposes. We collect surfaced sessionKeys so the renderer can
      // hydrate full results into clickable cards.
      const executeTool = async (name: string, args: Record<string, unknown>): Promise<ToolExecutionResult> => {
        switch (name) {
          case "search_sessions": {
            const query = typeof args.query === "string" ? args.query : "";
            const source = typeof args.source === "string" && args.source ? args.source : undefined;
            const projectPath = typeof args.project === "string" && args.project ? args.project : undefined;
            const limit = typeof args.limit === "number" ? Math.max(1, Math.min(50, Math.floor(args.limit))) : 20;
            const sessions = await store.searchSessions(deps.visibleSearchOptions({
              query,
              source: source as SearchOptions["source"],
              projectPath,
              limit,
            }));
            return {
              result: sessions.map((session) => ({
                sessionKey: session.sessionKey,
                title: session.displayTitle,
                source: session.source,
                project: session.projectPath,
                timestamp: session.timestamp,
                summary: session.aiSummary ?? session.firstQuestion ?? null,
                ...(session.missingTerms ? { missingTerms: session.missingTerms } : {}),
              })),
              sessionKeys: sessions.map((session) => session.sessionKey),
            };
          }
          case "list_projects": {
            const projects = await deps.listVisibleProjects(deps.visibleProjectOptions());
            return {
              result: projects.map((project) => ({ project: project.path, sessions: project.sessionCount })),
              sessionKeys: [],
            };
          }
          case "list_tags": {
            return { result: await store.listTags(), sessionKeys: [] };
          }
          case "get_session": {
            const sessionKey = typeof args.sessionKey === "string" ? args.sessionKey : "";
            if (!sessionKey) return { result: { error: "sessionKey is required." }, sessionKeys: [] };
            await deps.remoteSessionAccess.ensureDetails(sessionKey);
            const session = await store.getSession(sessionKey);
            if (!session) return { result: { error: "Session not found." }, sessionKeys: [] };
            const maxMessages = typeof args.maxMessages === "number"
              ? Math.max(1, Math.min(200, Math.floor(args.maxMessages)))
              : 40;
            const offset = typeof args.offset === "number" && args.offset > 0 ? Math.floor(args.offset) : 0;
            const messageList = await store.getMessages(sessionKey, offset, maxMessages);
            return {
              result: {
                sessionKey: session.sessionKey,
                title: session.displayTitle,
                source: session.source,
                project: session.projectPath,
                timestamp: session.timestamp,
                summary: session.aiSummary,
                totalMessages: session.messageCount,
                messages: messageList.map((message) => ({ role: message.role, content: message.content })),
              },
              sessionKeys: [session.sessionKey],
            };
          }
          default:
            return { result: { error: `Unknown tool: ${name}` }, sessionKeys: [] };
        }
      };

      const record = await deps.trackSummary?.(endpoint);
      const { reply, sessionKeys } = await runAiAssistantTurn(endpoint, messages, executeTool);
      await record?.();
      const sessions = (await Promise.all(sessionKeys.map((key) => store.getSession(key))))
        .filter((session): session is SessionSearchResult => session !== null);
      return { reply, sessions };
    },
  };
}
