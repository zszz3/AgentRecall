// @vitest-environment happy-dom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppTooltip } from "./app-tooltip";

function pointerOver(target: Element, relatedTarget: Element | null = null) {
  target.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse", relatedTarget }));
}

function pointerOut(target: Element, relatedTarget: Element | null = null) {
  target.dispatchEvent(new PointerEvent("pointerout", { bubbles: true, pointerType: "mouse", relatedTarget }));
}

describe("AppTooltip", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.useRealTimers();
  });

  it("opens after cold delay, stashes and restores native title, and stays steady across child elements", async () => {
    await act(async () => {
      root.render(
        createElement(
          "div",
          null,
          createElement(
            "button",
            { id: "btn", type: "button", title: "Team Space", "data-tooltip-placement": "right" },
            createElement("svg", { id: "icon" }),
          ),
          createElement(AppTooltip),
        ),
      );
    });

    const btn = container.querySelector<HTMLButtonElement>("#btn")!;
    const icon = container.querySelector<SVGSVGElement>("#icon")!;

    await act(async () => {
      pointerOver(btn);
    });
    // Native title is immediately stashed so macOS never shows a delayed duplicate tooltip.
    expect(btn.getAttribute("title")).toBeNull();
    await act(async () => {
      vi.advanceTimersByTime(250);
    });
    expect(document.body.querySelector(".ui-tooltip")).toBeNull();

    // Moving onto a child <svg> inside the same button must not cancel the tooltip.
    await act(async () => {
      pointerOut(btn, icon);
      pointerOver(icon, btn);
      vi.advanceTimersByTime(40);
    });

    const tip = document.body.querySelector<HTMLDivElement>(".ui-tooltip");
    expect(tip).not.toBeNull();
    expect(tip?.textContent).toBe("Team Space");

    await act(async () => {
      pointerOut(icon, null);
    });
    expect(document.body.querySelector(".ui-tooltip")).toBeNull();
    expect(btn.getAttribute("title")).toBe("Team Space");
  });

  it("switches to nested titled dot cleanly and uses warm delay when gliding between icons", async () => {
    await act(async () => {
      root.render(
        createElement(
          "div",
          null,
          createElement(
            "button",
            { id: "a", type: "button", title: "Models & Gateway" },
            createElement("i", { id: "dot", title: "Gateway running" }),
          ),
          createElement("button", { id: "b", type: "button", title: "Settings" }),
          createElement(AppTooltip),
        ),
      );
    });

    const btnA = container.querySelector<HTMLButtonElement>("#a")!;
    const dot = container.querySelector<HTMLElement>("#dot")!;
    const btnB = container.querySelector<HTMLButtonElement>("#b")!;

    await act(async () => {
      pointerOver(btnA);
      vi.advanceTimersByTime(290);
    });
    expect(document.body.querySelector(".ui-tooltip")?.textContent).toBe("Models & Gateway");

    // Moving onto a nested element with its own title switches tooltip after warm delay.
    await act(async () => {
      pointerOut(btnA, dot);
      pointerOver(dot, btnA);
      vi.advanceTimersByTime(65);
    });
    expect(document.body.querySelector(".ui-tooltip")?.textContent).toBe("Gateway running");
    expect(btnA.getAttribute("title")).toBe("Models & Gateway");

    // Gliding to a sibling icon opens in 60ms warm delay.
    await act(async () => {
      pointerOut(dot, btnB);
      pointerOver(btnB, dot);
      vi.advanceTimersByTime(65);
    });
    expect(document.body.querySelector(".ui-tooltip")?.textContent).toBe("Settings");
    expect(dot.getAttribute("title")).toBe("Gateway running");
  });

  it("updates visible text when title changes while hovered and dismisses on pointerdown or Escape", async () => {
    await act(async () => {
      root.render(
        createElement(
          "div",
          null,
          createElement("button", { id: "live", type: "button", title: "Old label" }),
          createElement(AppTooltip),
        ),
      );
    });
    const btn = container.querySelector<HTMLButtonElement>("#live")!;
    await act(async () => {
      pointerOver(btn);
      vi.advanceTimersByTime(290);
    });
    expect(document.body.querySelector(".ui-tooltip")?.textContent).toBe("Old label");

    await act(async () => {
      btn.setAttribute("title", "New label");
      await Promise.resolve();
    });
    expect(document.body.querySelector(".ui-tooltip")?.textContent).toBe("New label");
    expect(btn.getAttribute("title")).toBeNull();

    await act(async () => {
      btn.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    });
    expect(document.body.querySelector(".ui-tooltip")).toBeNull();
    expect(btn.getAttribute("title")).toBe("New label");

    await act(async () => {
      pointerOver(btn);
      vi.advanceTimersByTime(290);
    });
    expect(document.body.querySelector(".ui-tooltip")?.textContent).toBe("New label");
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(document.body.querySelector(".ui-tooltip")).toBeNull();
    expect(btn.getAttribute("title")).toBe("New label");
  });

  it("suppresses redundant labels on expanded nav rail while showing extended titles and collapsed labels", async () => {
    await act(async () => {
      root.render(
        createElement(
          "div",
          null,
          createElement(
            "aside",
            { className: "nav-rail", "data-expanded": "true" },
            createElement(
              "button",
              { id: "home", type: "button", className: "nav-rail-item", title: "Workbench" },
              createElement("span", { className: "nav-rail-label" }, "Workbench"),
            ),
            createElement(
              "button",
              { id: "lib", type: "button", className: "nav-rail-item", title: "Library (Skills, MCP, Memory)" },
              createElement("span", { className: "nav-rail-label" }, "Library"),
            ),
          ),
          createElement(
            "aside",
            { className: "nav-rail", "data-expanded": "false" },
            createElement(
              "button",
              { id: "team", type: "button", className: "nav-rail-item", title: "Team Space", "data-tooltip-placement": "right" },
              createElement("span", { className: "nav-rail-label" }, "Team"),
            ),
          ),
          createElement(AppTooltip),
        ),
      );
    });

    const home = container.querySelector<HTMLButtonElement>("#home")!;
    const lib = container.querySelector<HTMLButtonElement>("#lib")!;
    const team = container.querySelector<HTMLButtonElement>("#team")!;

    await act(async () => {
      pointerOver(home);
      vi.advanceTimersByTime(350);
    });
    expect(document.body.querySelector(".ui-tooltip")).toBeNull();
    expect(home.getAttribute("title")).toBe("Workbench");

    await act(async () => {
      pointerOut(home, lib);
      pointerOver(lib, home);
      vi.advanceTimersByTime(300);
    });
    expect(document.body.querySelector(".ui-tooltip")?.textContent).toBe("Library (Skills, MCP, Memory)");

    await act(async () => {
      pointerOut(lib, team);
      pointerOver(team, lib);
      vi.advanceTimersByTime(80);
    });
    expect(document.body.querySelector(".ui-tooltip")?.textContent).toBe("Team Space");
  });
});
