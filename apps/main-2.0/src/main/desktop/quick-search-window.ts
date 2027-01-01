import { BrowserWindow, screen, shell } from "electron";
import { normalizeExternalLink } from "../../core/external-link";
import { DEEPSEEK_WEB_URL, openDeepSeekWebSessionPage } from "../deepseek-web-session";

export interface QuickSearchWindowController {
  show(): void;
  hide(): void;
  getWindow(): BrowserWindow | null;
}

const QUICK_SEARCH_IDLE_DESTROY_MS = 60_000;

export function createQuickSearchWindowController(options: {
  preloadPath: string;
  rendererUrl?: string;
  rendererHtmlPath: string;
  onDidFinishLoad: (window: BrowserWindow) => void;
}): QuickSearchWindowController {
  let quickSearchWindow: BrowserWindow | null = null;
  let idleDestroyTimer: ReturnType<typeof setTimeout> | null = null;

  const clearIdleDestroyTimer = (): void => {
    if (idleDestroyTimer !== null) {
      clearTimeout(idleDestroyTimer);
      idleDestroyTimer = null;
    }
  };

  const scheduleIdleDestroy = (window: BrowserWindow): void => {
    clearIdleDestroyTimer();
    idleDestroyTimer = setTimeout(() => {
      idleDestroyTimer = null;
      if (quickSearchWindow === window && !window.isDestroyed() && !window.isVisible()) {
        window.destroy();
      }
    }, QUICK_SEARCH_IDLE_DESTROY_MS);
    idleDestroyTimer.unref();
  };

  const hideAndScheduleDestroy = (window: BrowserWindow): void => {
    if (!window.isDestroyed()) window.hide();
    scheduleIdleDestroy(window);
  };

  const createWindow = (): BrowserWindow => {
    const window = new BrowserWindow({
      width: 560,
      height: 430,
      minWidth: 560,
      minHeight: 430,
      maxWidth: 560,
      maxHeight: 430,
      show: false,
      frame: false,
      transparent: true,
      resizable: false,
      skipTaskbar: true,
      backgroundColor: "#00000000",
      webPreferences: {
        preload: options.preloadPath,
        sandbox: false,
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    window.webContents.on("will-navigate", (event) => event.preventDefault());
    window.webContents.on("did-finish-load", () => options.onDidFinishLoad(window));
    window.on("blur", () => hideAndScheduleDestroy(window));
    window.on("closed", () => {
      clearIdleDestroyTimer();
      if (quickSearchWindow === window) quickSearchWindow = null;
    });
    if (options.rendererUrl) {
      // Destroying the idle window while navigation is still in flight aborts the load (ERR_ABORTED).
      void window.loadURL(new URL("quick-search.html", options.rendererUrl).toString()).catch(() => undefined);
    } else {
      void window.loadFile(options.rendererHtmlPath).catch(() => undefined);
    }
    return window;
  };

  return {
    show(): void {
      clearIdleDestroyTimer();
      if (!quickSearchWindow || quickSearchWindow.isDestroyed()) {
        quickSearchWindow = createWindow();
      }
      const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
      const bounds = quickSearchWindow.getBounds();
      quickSearchWindow.setPosition(
        Math.round(display.workArea.x + (display.workArea.width - bounds.width) / 2),
        Math.round(display.workArea.y + Math.min(72, display.workArea.height * 0.08)),
      );
      quickSearchWindow.show();
      quickSearchWindow.focus();
      quickSearchWindow.webContents.focus();
    },

    hide(): void {
      if (quickSearchWindow && !quickSearchWindow.isDestroyed()) {
        hideAndScheduleDestroy(quickSearchWindow);
      }
    },

    getWindow(): BrowserWindow | null {
      return quickSearchWindow;
    },
  };
}

export interface DeepSeekWebWindowController {
  showSession(sessionId: string): Promise<void>;
}

export function createDeepSeekWebWindowController(): DeepSeekWebWindowController {
  let deepSeekWebWindow: BrowserWindow | null = null;

  const getWindow = (): BrowserWindow => {
    if (deepSeekWebWindow && !deepSeekWebWindow.isDestroyed()) return deepSeekWebWindow;
    const allowedOrigin = new URL(DEEPSEEK_WEB_URL).origin;
    const window = new BrowserWindow({
      width: 1280,
      height: 840,
      minWidth: 860,
      minHeight: 600,
      show: false,
      title: "DeepSeek Harness",
      backgroundColor: "#0a0b0d",
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        partition: "persist:deepseek-harness-web",
      },
    });
    window.webContents.setWindowOpenHandler(({ url }) => {
      const externalUrl = normalizeExternalLink(url);
      if (externalUrl) void shell.openExternal(externalUrl);
      return { action: "deny" };
    });
    window.webContents.on("will-navigate", (event, url) => {
      try {
        if (new URL(url).origin === allowedOrigin) return;
      } catch {
        // Invalid URLs are denied below.
      }
      event.preventDefault();
      const externalUrl = normalizeExternalLink(url);
      if (externalUrl) void shell.openExternal(externalUrl);
    });
    window.on("closed", () => {
      if (deepSeekWebWindow === window) deepSeekWebWindow = null;
    });
    deepSeekWebWindow = window;
    return window;
  };

  return {
    async showSession(sessionId: string): Promise<void> {
      const window = getWindow();
      window.hide();
      await openDeepSeekWebSessionPage(
        {
          loadURL: (url) => window.loadURL(url),
          executeJavaScript: (script) => window.webContents.executeJavaScript(script),
          show: () => window.show(),
          focus: () => window.focus(),
        },
        sessionId,
      );
    },
  };
}
