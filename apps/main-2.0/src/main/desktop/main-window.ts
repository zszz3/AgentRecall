import { app, BrowserWindow, globalShortcut, Menu } from "electron";
import { textContextMenuTemplate } from "./text-context-menu";
import { MIN_WINDOW_HEIGHT, MIN_WINDOW_WIDTH, type WindowBoundsController } from "./window-bounds";

export interface MainWindowControllerOptions {
  productName: string;
  preloadPath: string;
  rendererUrl?: string;
  rendererHtmlPath: string;
  windowBounds: WindowBoundsController;
}

export interface MainWindowController {
  getWindow(): BrowserWindow | null;
  create(): void;
  show(options?: { focusSearch?: boolean }): void;
  toggle(): void;
  send(channel: string, ...args: unknown[]): void;
  registerGlobalShortcut(accelerator: string): boolean;
  unregisterAllGlobalShortcuts(): void;
}

export function createMainWindowController(options: MainWindowControllerOptions): MainWindowController {
  let mainWindow: BrowserWindow | null = null;
  let registeredGlobalShortcut: string | null = null;

  const create = (): void => {
    const initialBounds = options.windowBounds.getRestoredBounds();
    mainWindow = new BrowserWindow({
      ...initialBounds,
      minWidth: MIN_WINDOW_WIDTH,
      minHeight: MIN_WINDOW_HEIGHT,
      title: options.productName,
      show: false,
      // On macOS the window paints the system sidebar material; the renderer tints the
      // navigation frame translucently over it and keeps the page card opaque.
      ...(process.platform === "darwin"
        ? {
            titleBarStyle: "hiddenInset" as const,
            trafficLightPosition: { x: 14, y: 12 },
            vibrancy: "sidebar" as const,
            visualEffectState: "followWindow" as const,
            backgroundColor: "#00000000",
          }
        : { backgroundColor: "#0e1117" }),
      webPreferences: {
        preload: options.preloadPath,
        sandbox: false,
        contextIsolation: true,
        nodeIntegration: false,
      },
    });

    if (options.windowBounds.shouldRestoreMaximized()) mainWindow.maximize();

    mainWindow.webContents.on("did-fail-load", (_event, errorCode, errorDescription, validatedURL) => {
      console.error("[renderer] did-fail-load", { errorCode, errorDescription, validatedURL });
    });
    mainWindow.webContents.on("console-message", (details) => {
      if (details.level === "error") console.error("[renderer]", details.message, `${details.sourceId}:${details.lineNumber}`);
      else console.log("[renderer]", details.message);
    });
    mainWindow.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    mainWindow.webContents.on("will-navigate", (event) => event.preventDefault());

    const window = mainWindow;
    window.webContents.on("context-menu", (_event, params) => {
      const template = textContextMenuTemplate(params, app.getLocale().startsWith("zh"));
      if (template.length > 0) Menu.buildFromTemplate(template).popup({ window });
    });

    let scrollGestureOpen = false;
    window.webContents.on("input-event", (_event, input) => {
      if (input.type === "gestureScrollBegin") {
        if (!scrollGestureOpen) {
          scrollGestureOpen = true;
          window.webContents.send("input:scroll-gesture", "begin");
        }
      } else if (input.type === "gestureScrollEnd" || input.type === "gestureFlingStart") {
        if (scrollGestureOpen) {
          scrollGestureOpen = false;
          window.webContents.send("input:scroll-gesture", "end");
        }
      }
    });
    window.on("blur", () => {
      if (scrollGestureOpen && !window.isDestroyed()) {
        scrollGestureOpen = false;
        window.webContents.send("input:scroll-gesture", "cancel");
      }
    });

    options.windowBounds.attach(mainWindow);
    mainWindow.on("ready-to-show", () => mainWindow?.show());
    mainWindow.on("closed", () => {
      mainWindow = null;
    });

    if (options.rendererUrl) {
      void mainWindow.loadURL(options.rendererUrl);
    } else {
      void mainWindow.loadFile(options.rendererHtmlPath);
    }
  };

  const getLiveWindow = (): BrowserWindow | null =>
    mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;

  const show = (showOptions: { focusSearch?: boolean } = {}): void => {
    if (!getLiveWindow()) create();
    const active = getLiveWindow();
    if (!active) return;
    active.show();
    active.focus();
    if (showOptions.focusSearch) active.webContents.send("focus-search");
  };

  const toggle = (): void => {
    const active = getLiveWindow();
    if (active?.isVisible() && active.isFocused()) {
      active.hide();
      return;
    }
    show({ focusSearch: true });
  };

  const send = (channel: string, ...args: unknown[]): void => {
    const active = getLiveWindow();
    if (active) {
      active.webContents.send(channel, ...args);
    }
  };

  const registerGlobalShortcut = (accelerator: string): boolean => {
    if (registeredGlobalShortcut === accelerator) return true;
    const previous = registeredGlobalShortcut;
    if (previous) {
      globalShortcut.unregister(previous);
      registeredGlobalShortcut = null;
    }
    if (!accelerator) return true;
    if (globalShortcut.register(accelerator, toggle)) {
      registeredGlobalShortcut = accelerator;
      return true;
    }
    if (previous && globalShortcut.register(previous, toggle)) {
      registeredGlobalShortcut = previous;
    }
    return false;
  };

  const unregisterAllGlobalShortcuts = (): void => {
    globalShortcut.unregisterAll();
    registeredGlobalShortcut = null;
  };

  return {
    getWindow: getLiveWindow,
    create,
    show,
    toggle,
    send,
    registerGlobalShortcut,
    unregisterAllGlobalShortcuts,
  };
}
