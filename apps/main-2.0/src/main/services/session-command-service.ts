import * as fs from "node:fs";
import { homedir } from "node:os";
import * as path from "node:path";
import {
  reconstructCodexResponsesRequest,
  resolveCodexResponsesRequest,
  type CodexRequestExport,
  type CodexRequestFidelity,
} from "../../core/codex-request-export";
import {
  formatSessionJson,
  formatSessionMarkdown,
  formatSessionPlainText,
  type SessionJsonExportFormat,
  type SessionMarkdownExportOptions,
} from "../../core/format-session";
import {
  getResumeCommand,
  openDeepSeekWebInTerminal,
  openNativeApp,
  openResumeInSpecificTerminal,
  openResumeInTerminal,
  probeDeepSeekWeb,
  revealInFileManager,
  waitForDeepSeekWeb,
  type AppSettings,
} from "../../core/platform";
import { routeResumeSession, type ResumeRouteResult } from "../../core/resume-router";
import {
  extractSessionContextComponents,
  type SessionContextComponents,
} from "../../core/session-context-components";
import { focusLiveSessionTerminal } from "../../core/session-focus";
import { isLocalSessionEnvironment } from "../../core/session-environment";
import { resolveCodexSqliteRolloutPath } from "../../core/session-loaders/codex-sqlite-history";
import type { SessionStore } from "../../core/session-store";
import type {
  LiveSessionSnapshot,
  SessionMessage,
  SessionSearchResult,
  SessionTraceEvent,
} from "../../core/types";
import type { SessionJsonExportFormat as JsonExportFormat } from "../../core/format-session";
import type { RemoteSessionAccess } from "./remote-session-access";

export interface SessionCommandServiceDependencies {
  store: SessionStore;
  remoteAccess: RemoteSessionAccess;
  getSettings(): AppSettings;
  loadLiveSessions(): Promise<LiveSessionSnapshot>;
  copyText(text: string): void;
  openExternal(url: string): Promise<unknown>;
  openDeepSeekWebSession(sessionId: string): Promise<void>;
  /** Bring an already-running DeepSeek Harness Desktop window forward without launching it. */
  activateRunningDeepSeekDesktop(): Promise<boolean>;
  chooseMarkdownPath(defaultFileName: string): Promise<string | null>;
  chooseJsonFormat(): Promise<JsonExportFormat | null>;
  chooseJsonPath(defaultFileName: string): Promise<string | null>;
  writeTextFile(filePath: string, content: string): Promise<void>;
  showJsonExportNotice(
    filePath: string,
    fidelity: CodexRequestFidelity,
  ): Promise<void>;
}

export interface SessionJsonExportResult {
  exported: boolean;
  fidelity?: CodexRequestFidelity;
}

type SessionExportContent = {
  session: SessionSearchResult;
  messages: SessionMessage[];
  traceEvents: SessionTraceEvent[];
};

/**
 * Owns native actions launched from a Session card or detail page.
 *
 * Resume routing, remote preflight, and export fidelity stay behind one
 * interface instead of leaking platform branches into IPC registration.
 */
export class SessionCommandService {
  constructor(private readonly dependencies: SessionCommandServiceDependencies) {}

  async getContextComponents(sessionKey: string): Promise<SessionContextComponents> {
    const session = await this.dependencies.store.getSession(sessionKey);
    if (!session) {
      return {
        status: "source_unavailable",
        source: "codex-cli",
        format: null,
        components: [],
      };
    }
    try {
      return await extractSessionContextComponents({
        source: session.source,
        rawId: session.rawId,
        filePath: isLocalSessionEnvironment(session) ? session.filePath : null,
        sourceAvailable: session.sourceAvailable,
      });
    } catch {
      return {
        status: "source_unavailable",
        source: session.source,
        format: null,
        components: [],
      };
    }
  }

  async copyResumeCommand(sessionKey: string): Promise<void> {
    const session = await this.dependencies.store.getSession(sessionKey);
    if (!session) return;
    const options = session.environmentKind === "wsl"
      ? await this.dependencies.remoteAccess.requireWslResumeOptions(session)
      : { sshArgs: await this.dependencies.remoteAccess.requireSshArgs(session) };
    this.dependencies.copyText(getResumeCommand(session, this.dependencies.getSettings(), options));
  }

  async resume(sessionKey: string): Promise<ResumeRouteResult> {
    const session = await this.dependencies.store.getSession(sessionKey);
    if (!session) return { route: "resume" };
    if (session.environmentKind === "wsl") return this.resumeWsl(session);

    const sshArgs = await this.dependencies.remoteAccess.requireSshArgs(session);
    if (!isLocalSessionEnvironment(session)) {
      await this.dependencies.remoteAccess.ensureResumePreflight(session);
      await openResumeInTerminal(session, this.dependencies.getSettings(), { sshArgs });
      await this.dependencies.store.markResumed(sessionKey);
      return { route: "resume" };
    }

    if (session.source === "deepseek-cli") {
      // Desktop has no supported per-session deep link; focusing it does not resume the session.
      if (await this.dependencies.activateRunningDeepSeekDesktop()) {
        return { route: "desktop-app" };
      }
      if (!await probeDeepSeekWeb()) {
        await openDeepSeekWebInTerminal(session.projectPath || homedir(), this.dependencies.getSettings());
        if (!await waitForDeepSeekWeb()) {
          throw new Error("DeepSeek Harness Web did not start on http://127.0.0.1:3080.");
        }
      }
      await this.dependencies.openDeepSeekWebSession(session.rawId);
      await this.dependencies.store.markResumed(sessionKey);
      return { route: "resume" };
    }

    const snapshot = process.platform === "linux" ? null : await this.dependencies.loadLiveSessions();
    const route = routeResumeSession(session, snapshot && !snapshot.error ? snapshot.sessions : []);
    if (route.route === "app") {
      await openNativeApp(session, { openExternal: this.dependencies.openExternal });
    } else if (route.route === "focus") {
      await focusLiveSessionTerminal(route.pid, {
        title: session.displayTitle || session.originalTitle,
        projectPath: session.projectPath,
        sessionId: session.rawId,
      });
    } else {
      await openResumeInTerminal(session, this.dependencies.getSettings(), { sshArgs });
    }
    await this.dependencies.store.markResumed(sessionKey);
    return route;
  }

  async resumeInIterm(sessionKey: string): Promise<void> {
    const session = await this.dependencies.store.getSession(sessionKey);
    if (!session) return;
    if (session.environmentKind === "wsl") {
      await this.dependencies.remoteAccess.ensureWslResumePreflight(session);
      await openResumeInSpecificTerminal(
        session,
        this.dependencies.getSettings(),
        "iTerm",
        await this.dependencies.remoteAccess.requireWslResumeOptions(session),
      );
    } else {
      const sshArgs = await this.dependencies.remoteAccess.requireSshArgs(session);
      await this.dependencies.remoteAccess.ensureResumePreflight(session);
      await openResumeInSpecificTerminal(
        session,
        this.dependencies.getSettings(),
        "iTerm",
        { sshArgs },
      );
    }
    await this.dependencies.store.markResumed(sessionKey);
  }

  async openApp(sessionKey: string): Promise<boolean> {
    const session = await this.dependencies.store.getSession(sessionKey);
    if (!session || !isLocalSessionEnvironment(session)) return false;
    await openNativeApp(session, { openExternal: this.dependencies.openExternal });
    return true;
  }

  async reveal(sessionKey: string): Promise<boolean> {
    const session = await this.dependencies.store.getSession(sessionKey);
    if (!session || !isLocalSessionEnvironment(session)) return false;
    await revealInFileManager(resolveSessionRevealPath(session));
    return true;
  }

  async copyMarkdown(sessionKey: string): Promise<void> {
    const content = await this.loadExportContent(sessionKey);
    if (!content) return;
    this.dependencies.copyText(formatSessionMarkdown(
      content.session,
      content.messages,
      content.traceEvents,
    ));
  }

  async exportMarkdown(
    sessionKey: string,
    options?: SessionMarkdownExportOptions,
  ): Promise<boolean> {
    const content = await this.loadExportContent(sessionKey, options?.includeToolTrace !== false);
    if (!content) return false;
    const exportPath = await this.dependencies.chooseMarkdownPath(
      exportFileName(content.session, "md"),
    );
    if (!exportPath) return false;
    await this.dependencies.writeTextFile(
      exportPath,
      formatSessionMarkdown(content.session, content.messages, content.traceEvents, {
        includeToolTrace: options?.includeToolTrace !== false,
      }),
    );
    return true;
  }

  async exportJson(sessionKey: string): Promise<SessionJsonExportResult> {
    await this.dependencies.remoteAccess.ensureDetails(sessionKey);
    const session = await this.dependencies.store.getSession(sessionKey);
    if (!session) return { exported: false };
    const format = await this.dependencies.chooseJsonFormat();
    if (!format) return { exported: false };
    const exportPath = await this.dependencies.chooseJsonPath(exportFileName(session, "json"));
    if (!exportPath) return { exported: false };

    const codexRequest = await this.resolveCodexRequest(session, format);
    const fidelity = codexRequest?.fidelity ?? "normalized";
    await this.dependencies.writeTextFile(
      exportPath,
      formatSessionJson(
        await this.dependencies.store.getAllMessages(sessionKey),
        format,
        codexRequest?.body,
      ),
    );
    await this.dependencies.showJsonExportNotice(exportPath, fidelity);
    return { exported: true, fidelity };
  }

  async copyPlainText(sessionKey: string): Promise<void> {
    const content = await this.loadExportContent(sessionKey);
    if (!content) return;
    this.dependencies.copyText(formatSessionPlainText(
      content.session,
      content.messages,
      content.traceEvents,
    ));
  }

  private async resumeWsl(session: SessionSearchResult): Promise<ResumeRouteResult> {
    const options = await this.dependencies.remoteAccess.requireWslResumeOptions(session);
    await this.dependencies.remoteAccess.ensureWslResumePreflight(session);
    await openResumeInTerminal(session, this.dependencies.getSettings(), options);
    await this.dependencies.store.markResumed(session.sessionKey);
    return { route: "resume" };
  }

  private async loadExportContent(
    sessionKey: string,
    includeToolTrace = true,
  ): Promise<SessionExportContent | null> {
    await this.dependencies.remoteAccess.ensureDetails(sessionKey);
    const session = await this.dependencies.store.getSession(sessionKey);
    if (!session) return null;
    const [messages, traceEvents] = await Promise.all([
      this.dependencies.store.getAllMessages(sessionKey),
      includeToolTrace
        ? this.dependencies.store.getTraceEvents(sessionKey)
        : Promise.resolve([]),
    ]);
    return { session, messages, traceEvents };
  }

  private async resolveCodexRequest(
    session: SessionSearchResult,
    format: SessionJsonExportFormat,
  ): Promise<CodexRequestExport | null> {
    const isCodexSession = [
      "codex-cli",
      "codex-app",
      "tcodex-cli",
    ].includes(session.source);
    if (!isCodexSession || !isLocalSessionEnvironment(session)) return null;
    if (format === "openai_responses") {
      return resolveCodexResponsesRequest({
        filePath: session.filePath,
        rawId: session.rawId,
        traceRoot: process.env.CODEX_ROLLOUT_TRACE_ROOT?.trim() || undefined,
      });
    }
    const reconstructed = await reconstructCodexResponsesRequest(session.filePath, session.rawId);
    return reconstructed ? { body: reconstructed, fidelity: "reconstructed" } : null;
  }
}

function resolveSessionRevealPath(
  session: Pick<SessionSearchResult, "filePath" | "projectPath" | "rawId">,
): string {
  const filePath = session.filePath.trim();
  if (filePath) {
    if (path.basename(filePath) === "thread_history_1.sqlite") {
      const rollout = resolveCodexSqliteRolloutPath(filePath, session.rawId);
      if (rollout && fs.existsSync(rollout)) return rollout;
    }
    if (fs.existsSync(filePath)) return filePath;
    if (session.projectPath && fs.existsSync(session.projectPath)) return session.projectPath;
    return filePath;
  }
  return session.projectPath;
}

function exportFileName(
  session: SessionSearchResult,
  extension: "md" | "json",
): string {
  const title = session.displayTitle || session.originalTitle || session.rawId;
  const safeTitle = title
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return `${safeTitle || "session"}.${extension}`;
}
