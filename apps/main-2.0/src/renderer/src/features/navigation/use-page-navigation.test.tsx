// @vitest-environment happy-dom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { recordKeepAlivePage, usePageNavigation, type PageNavigation } from "./use-page-navigation";

describe("usePageNavigation", () => {
  let container: HTMLDivElement;
  let root: Root;
  let navigation: PageNavigation;
  const renders: Array<{ page: string; request: unknown }> = [];

  function Harness() {
    navigation = usePageNavigation();
    renders.push({ page: navigation.activePage, request: navigation.request });
    return null;
  }

  beforeEach(async () => {
    Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
    renders.length = 0;
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root.render(createElement(Harness)));
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it("hands a request to the page it opens in the same render and drops it when the user moves on", () => {
    expect(navigation.activePage).toBe("workbench");
    act(() => navigation.open({ page: "skills", discovery: true }));
    expect(renders.find((render) => render.page === "skills")?.request).toEqual({ page: "skills", discovery: true });

    act(() => navigation.navigate("sessions"));
    expect(navigation.request).toBeNull();

    act(() => navigation.open({ page: "providers", view: "gateway-overview" }));
    expect(navigation.request).toEqual({ page: "providers", view: "gateway-overview" });
    act(() => navigation.consumeRequest());
    expect(navigation.request).toBeNull();
    expect(navigation.activePage).toBe("providers");
  });

  it("caps mounted keep-alive pages with LRU promotion and eviction", () => {
    let pages = recordKeepAlivePage(["workbench"], "sessions", 3);
    expect(pages).toEqual(["workbench", "sessions"]);

    pages = recordKeepAlivePage(pages, "observability", 3);
    expect(pages).toEqual(["workbench", "sessions", "observability"]);

    // Revisiting workbench promotes it so sessions becomes the oldest entry.
    pages = recordKeepAlivePage(pages, "workbench", 3);
    expect(pages).toEqual(["sessions", "observability", "workbench"]);

    // Visiting a 4th distinct page evicts the oldest mounted page (sessions).
    pages = recordKeepAlivePage(pages, "skills", 3);
    expect(pages).toEqual(["observability", "workbench", "skills"]);
  });
});
