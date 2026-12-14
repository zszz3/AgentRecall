import type { BrowserWindow, WebContents } from "electron";
import type { AppSettings, AppSettingsUpdate } from "../../core/platform/app-settings";
import type { NativeDialogs } from "../desktop/native-dialogs";
import { SIMILAR } from "../../shared/ipc/similar-sessions";
import type { SimilarSessionService } from "../services/similar-session-service";
import { combineIpcDisposers, registerIpcHandler, type IpcMainRegistrar } from "./register-ipc-handler";

export function registerSimilarSessions(ipc: IpcMainRegistrar, deps: {
  similarSessions: Pick<SimilarSessionService, "search" | "getStatus" | "indexPending" | "remove">;
  mainWindow: { getWindow(): BrowserWindow | null };
  nativeDialogs: Pick<NativeDialogs, "confirmModelRemoval">;
  applySettingsUpdate(update: AppSettingsUpdate): Promise<AppSettings>;
}): () => void {
  function authorize(sender: WebContents): void {
    if (deps.mainWindow.getWindow()?.webContents !== sender) throw new Error("Main window required");
  }

  return combineIpcDisposers([
    registerIpcHandler(ipc, SIMILAR.search, ({ sender }, request) => {
      authorize(sender);
      return deps.similarSessions.search(request);
    }),
    registerIpcHandler(ipc, SIMILAR.index, async ({ sender }, action) => {
      authorize(sender);
      if (action === "retry") deps.similarSessions.indexPending();
      if (action === "remove" && await deps.nativeDialogs.confirmModelRemoval(sender.id)) {
        await deps.applySettingsUpdate({ semanticIndexEnabled: false });
        await deps.similarSessions.remove();
      }
      return deps.similarSessions.getStatus();
    }),
  ]);
}
