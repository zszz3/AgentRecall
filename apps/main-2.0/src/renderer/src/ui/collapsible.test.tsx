// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Collapsible } from "./collapsible";

function mockReducedMotion(reduced: boolean) {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: vi.fn((query: string) => ({
      matches: reduced && query.includes("prefers-reduced-motion"),
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })),
  });
}

describe("Collapsible", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    vi.useFakeTimers();
    mockReducedMotion(false);
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("mounts on open, delays unmount on collapse, and unmounts on transitionend or timeout", async () => {
    await act(async () => {
      root.render(
        <Collapsible open={false}>
          <div data-testid="body">Content</div>
        </Collapsible>,
      );
    });
    expect(host.querySelector("[data-testid='body']")).toBeNull();

    await act(async () => {
      root.render(
        <Collapsible open={true}>
          <div data-testid="body">Content</div>
        </Collapsible>,
      );
    });
    expect(host.querySelector("[data-testid='body']")).not.toBeNull();
    await act(async () => {
      vi.advanceTimersByTime(40);
    });
    const el = host.querySelector(".ui-collapsible") as HTMLDivElement;
    expect(el.dataset.open).toBe("true");

    await act(async () => {
      root.render(
        <Collapsible open={false}>
          <div data-testid="body">Content</div>
        </Collapsible>,
      );
    });
    // Still mounted while collapsing out.
    expect(host.querySelector("[data-testid='body']")).not.toBeNull();
    expect(el.dataset.open).toBe("false");
    expect(el.dataset.settled).toBeUndefined();

    // transitionend for an unrelated property should not unmount early.
    await act(async () => {
      const ignored = new Event("transitionend", { bubbles: true }) as Event & { propertyName: string };
      ignored.propertyName = "opacity";
      el.dispatchEvent(ignored);
    });
    expect(host.querySelector("[data-testid='body']")).not.toBeNull();

    // Safety timeout unmounts reliably even without transitionend.
    await act(async () => {
      vi.advanceTimersByTime(230);
    });
    expect(host.querySelector("[data-testid='body']")).toBeNull();
  });

  it("unmounts immediately when grid-template-rows transitionend fires", async () => {
    await act(async () => {
      root.render(
        <Collapsible open={true}>
          <div data-testid="body">Content</div>
        </Collapsible>,
      );
    });
    const el = host.querySelector(".ui-collapsible") as HTMLDivElement;
    expect(el.dataset.settled).toBe("true");

    await act(async () => {
      root.render(
        <Collapsible open={false}>
          <div data-testid="body">Content</div>
        </Collapsible>,
      );
    });
    expect(host.querySelector("[data-testid='body']")).not.toBeNull();

    await act(async () => {
      const event = new Event("transitionend", { bubbles: true }) as Event & { propertyName: string };
      event.propertyName = "grid-template-rows";
      el.dispatchEvent(event);
    });
    expect(host.querySelector("[data-testid='body']")).toBeNull();
  });

  it("switches synchronously when animate={false}", async () => {
    await act(async () => {
      root.render(
        <Collapsible open={true} animate={false}>
          <div data-testid="body">Instant</div>
        </Collapsible>,
      );
    });
    expect(host.querySelector("[data-testid='body']")).not.toBeNull();
    expect((host.querySelector(".ui-collapsible") as HTMLDivElement).dataset.animate).toBe("false");

    await act(async () => {
      root.render(
        <Collapsible open={false} animate={false}>
          <div data-testid="body">Instant</div>
        </Collapsible>,
      );
    });
    expect(host.querySelector("[data-testid='body']")).toBeNull();
  });

  it("cancels pending unmount when rapidly reopened mid-collapse", async () => {
    await act(async () => {
      root.render(
        <Collapsible open={true}>
          <div data-testid="body">Keep alive</div>
        </Collapsible>,
      );
    });
    await act(async () => {
      root.render(
        <Collapsible open={false}>
          <div data-testid="body">Keep alive</div>
        </Collapsible>,
      );
    });
    await act(async () => {
      vi.advanceTimersByTime(80);
    });
    await act(async () => {
      root.render(
        <Collapsible open={true}>
          <div data-testid="body">Keep alive</div>
        </Collapsible>,
      );
    });
    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    expect(host.querySelector("[data-testid='body']")).not.toBeNull();
    const el = host.querySelector(".ui-collapsible") as HTMLDivElement;
    expect(el.dataset.open).toBe("true");
    expect(el.dataset.settled).toBe("true");
  });

  it("respects prefers-reduced-motion with synchronous unmount", async () => {
    mockReducedMotion(true);
    await act(async () => {
      root.render(
        <Collapsible open={true}>
          <div data-testid="body">Reduced</div>
        </Collapsible>,
      );
    });
    await act(async () => {
      root.render(
        <Collapsible open={false}>
          <div data-testid="body">Reduced</div>
        </Collapsible>,
      );
    });
    expect(host.querySelector("[data-testid='body']")).toBeNull();
  });

  it("cleans up pending timers on unmount with zero errors", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await act(async () => {
      root.render(
        <Collapsible open={true}>
          <div data-testid="body">Cleanup</div>
        </Collapsible>,
      );
    });
    await act(async () => {
      root.render(
        <Collapsible open={false}>
          <div data-testid="body">Cleanup</div>
        </Collapsible>,
      );
    });
    await act(async () => {
      root.unmount();
    });
    await act(async () => {
      vi.advanceTimersByTime(500);
    });
    expect(errorSpy).not.toHaveBeenCalled();
    // Re-create root so afterEach unmount stays clean.
    root = createRoot(host);
  });
});
