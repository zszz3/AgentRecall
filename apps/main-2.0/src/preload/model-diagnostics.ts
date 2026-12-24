import type { IpcRenderer, IpcRendererEvent } from "electron";
import {
  MODEL_DIAGNOSTIC_PROGRESS, MODEL_DIAGNOSTICS_IPC, type DiagnosticProgress, type DiagnosticReport, type DiagnosticSnapshot,
} from "../shared/ipc/model-diagnostics";

export function createModelDiagnosticsApi(ipc: Pick<IpcRenderer, "invoke" | "on" | "removeListener">) {
  return {
    getModelDiagnostics: (): Promise<DiagnosticSnapshot> => ipc.invoke(MODEL_DIAGNOSTICS_IPC.get.channel),
    runModelDiagnostics: (ids: string[]): Promise<DiagnosticReport[]> => ipc.invoke(MODEL_DIAGNOSTICS_IPC.run.channel, ids),
    cancelModelDiagnostics: (): Promise<void> => ipc.invoke(MODEL_DIAGNOSTICS_IPC.cancel.channel),
    onModelDiagnosticProgress: (callback: (progress: DiagnosticProgress) => void) => {
      const listener = (_event: IpcRendererEvent, progress: DiagnosticProgress) => callback(progress);
      ipc.on(MODEL_DIAGNOSTIC_PROGRESS, listener);
      return () => ipc.removeListener(MODEL_DIAGNOSTIC_PROGRESS, listener);
    },
  };
}
