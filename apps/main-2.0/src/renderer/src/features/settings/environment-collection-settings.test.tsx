// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EnvironmentUpsertInput, SessionEnvironment } from "../../../../core/types";
import { ConnectionsSettings } from "./connections-settings";
import { SshEnvironmentDialog } from "./ssh-environment-dialog";
import { WslEnvironmentDialog } from "./wsl-environment-dialog";

const environment: SessionEnvironment = {
  id: "synthetic", kind: "ssh", label: "Test host", host: "test.invalid", hostAlias: null,
  user: "tester", port: 22, authMode: "password", identityFile: null, enabled: true,
  collectionTimeoutSeconds: 600, collectionMaxBufferMiB: 256, syncState: "idle",
  lastSyncedAt: null, lastError: null, createdAt: 1, updatedAt: 1,
};

describe("environment collection settings interactions", () => {
  let container: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    Object.defineProperty(window, "sessionSearch", { configurable: true, value: {
      listSshConfigHosts: vi.fn(async () => [{ alias: "synthetic", hostName: "test.invalid", user: null, port: null, identityFile: null }]),
      listWslDistributionDetails: vi.fn(async () => [{ name: "Ubuntu", state: "stopped", isDefault: true }]),
    } });
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  });
  async function flushMicrotasks(): Promise<void> { await Promise.resolve(); await Promise.resolve(); }

  function input(label: string): HTMLInputElement {
    const field = [...container.querySelectorAll("label")].find((element) => element.textContent?.includes(label))?.querySelector("input");
    expect(field, label).toBeTruthy();
    return field!;
  }
  async function change(label: string, value: string): Promise<void> {
    const field = input(label);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }
  async function click(text: string): Promise<void> {
    const button = [...container.querySelectorAll("button")].find((element) => element.textContent?.trim() === text || element.getAttribute("aria-label") === text);
    expect(button, text).toBeTruthy();
    await act(async () => button!.click());
  }

  it.each(["ssh", "wsl"] as const)("saves custom collection limits when adding %s", async (kind) => {
    const save = vi.fn(async () => undefined);
    await act(async () => root.render(createElement(kind === "ssh" ? SshEnvironmentDialog : WslEnvironmentDialog, {
      environments: [], language: "en", feedback: null, onSaveEnvironment: save, onClose: vi.fn(),
    })));
    if (kind === "ssh") await click("Manual add");
    expect(input("Collection timeout").value).toBe("90");
    expect(input("Output buffer").value).toBe("128");
    await change("Collection timeout", "600");
    await change("Output buffer", "256");
    if (kind === "ssh") {
      await change("Display name", "devbox");
      await change("Host", "test.invalid");
    }
    await act(async () => {
      const submit = [...container.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Add")!;
      submit.click();
      await flushMicrotasks();
    });
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ kind, collectionTimeoutSeconds: 600, collectionMaxBufferMiB: 256 }));
  });

  it.each([false, true])("preserves untouched limits when re-enabling an SSH host (timeout edited: %s)", async (editTimeout) => {
    const save = vi.fn(async (_input: EnvironmentUpsertInput) => undefined);
    await act(async () => root.render(createElement(SshEnvironmentDialog, {
      environments: [{ ...environment, hostAlias: "synthetic", enabled: false }],
      language: "en", feedback: null, onSaveEnvironment: save, onClose: vi.fn(),
    })));
    await act(async () => container.querySelector<HTMLInputElement>('input[aria-label="Select synthetic"]')!.click());
    if (editTimeout) await change("Collection timeout", "900");
    await click("Add");
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ id: environment.id, enabled: true }));
    const request = save.mock.lastCall?.[0];
    if (editTimeout) expect(request).toHaveProperty("collectionTimeoutSeconds", 900);
    else expect(request).not.toHaveProperty("collectionTimeoutSeconds");
    expect(request).not.toHaveProperty("collectionMaxBufferMiB");
  });

  it("validates edits, preserves authentication, disables duplicate saves and retains failed input", async () => {
    let reject!: (error: Error) => void;
    const save = vi.fn(() => new Promise<void>((_resolve, fail) => { reject = fail; }));
    await act(async () => root.render(createElement(ConnectionsSettings, {
      language: "en", platform: "win32", environments: [environment], environmentHealthReports: {}, diagnosingEnvironmentId: null,
      onAddSsh: vi.fn(), onRefreshEnvironment: vi.fn(), onDiagnoseEnvironment: vi.fn(), onDeleteEnvironment: vi.fn(), onSaveEnvironment: save,
    })));
    await click("Sync settings Test host");
    expect(input("Collection timeout").value).toBe("600");
    await change("Collection timeout", "9");
    await click("Save");
    expect(save).not.toHaveBeenCalled();
    expect(container.textContent).toContain("integer");
    await change("Collection timeout", "900");
    await click("Save");
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ ...environment, collectionTimeoutSeconds: 900 }));
    expect([...container.querySelectorAll("button")].find((button) => button.textContent === "Save")?.disabled).toBe(true);
    await act(async () => reject(new Error("Synthetic save failure")));
    expect(container.textContent).toContain("Synthetic save failure");
    expect(input("Collection timeout").value).toBe("900");
  });
});
