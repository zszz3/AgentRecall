// @vitest-environment happy-dom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { SectionList } from "./section-list";

it("allows multiple sections to expand independently and folds an open section when clicked again", async () => {
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  const section = (id: string) => ({ id, title: id, count: 1, content: <p>{`in ${id}`}</p> });
  await act(async () => root.render(<SectionList label="l" searchLabel="s" language="en" action={null} sections={[section("a"), section("b")]} search={() => []} emptyText="" />));
  const click = (index: number) => act(async () => container.querySelectorAll<HTMLButtonElement>(".skill-section-head")[index]!.click());
  const open = () => [...container.querySelectorAll("p")].map((node) => node.textContent);
  const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 250)); });
  expect(open()).toEqual(["in a"]);
  await click(1);
  expect(open()).toEqual(["in a", "in b"]);
  await click(1);
  await settle();
  expect(open()).toEqual(["in a"]);
  await click(0);
  await settle();
  expect(open()).toEqual([]);
  await act(async () => root.unmount());
});
