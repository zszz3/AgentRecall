import type { IpcMainInvokeEvent, WebContents } from "electron";
import { MODEL_DIAGNOSTIC_PROGRESS, MODEL_DIAGNOSTICS_IPC } from "../../shared/ipc/model-diagnostics";
import type { ModelDiagnosticsService } from "../services/model-diagnostics-service";
import { combineIpcDisposers, registerIpcHandler, type IpcMainRegistrar } from "./register-ipc-handler";

export function registerModelDiagnosticsIpc(
  ipc: IpcMainRegistrar,
  service: Pick<ModelDiagnosticsService, "snapshot" | "run" | "cancel">,
  mainContents: () => WebContents | undefined,
) {
  function authorize(event: IpcMainInvokeEvent) {
    if (event.sender !== mainContents() || !event.senderFrame || event.senderFrame !== event.sender.mainFrame) {
      throw new Error("Model diagnostics require the main window.");
    }
  }
  const stop = () => {
    void service.cancel().catch(() => console.error("Failed to stop model diagnostics after window closed."));
  };
  return combineIpcDisposers([
    registerIpcHandler(ipc, MODEL_DIAGNOSTICS_IPC.get, async (event) => {
      authorize(event);
      try {
        return await service.snapshot();
      } catch {
        throw new Error("Unable to read local model activity or reports.");
      }
    }),
    registerIpcHandler(ipc, MODEL_DIAGNOSTICS_IPC.run, async (event, ids) => {
      authorize(event);
      const owner = event.sender;
      owner.once("destroyed", stop);
      owner.once("render-process-gone", stop);
      owner.once("did-start-navigation", stop);
      try {
        return await service.run(ids, (progress) => {
          if (!owner.isDestroyed()) owner.send(MODEL_DIAGNOSTIC_PROGRESS, progress);
        });
      } catch {
        throw new Error("Unable to run model checks. Refresh the list and try again.");
      } finally {
        owner.removeListener("destroyed", stop);
        owner.removeListener("render-process-gone", stop);
        owner.removeListener("did-start-navigation", stop);
      }
    }),
    registerIpcHandler(ipc, MODEL_DIAGNOSTICS_IPC.cancel, async (event) => {
      authorize(event);
      try {
        await service.cancel();
      } catch {
        throw new Error("Unable to stop model checks.");
      }
    }),
  ]);
}
