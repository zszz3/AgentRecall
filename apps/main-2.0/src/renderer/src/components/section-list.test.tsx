// @vitest-environment happy-dom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { SectionList } from "./section-list";

it("opens one section at a time and folds the open one when it is clicked again", async () => {
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  const section = (id: string) => ({ id, title: id, count: 1, content: <p>{`in ${id}`}</p> });
  await act(async () => root.render(<SectionList label="l" searchLabel="s" language="en" action={null} sections={[section("a"), section("b")]} search={() => []} emptyText="" />));
  const click = (index: number) => act(async () => container.querySelectorAll<HTMLButtonElement>(".skill-section-head")[index]!.click());
  const open = () => [...container.querySelectorAll("p")].map((node) => node.textContent);
  expect(open()).toEqual(["in a"]);
  await click(1);
  expect(open()).toEqual(["in b"]);
  await click(1);
  expect(open()).toEqual([]);
  await click(0);
  expect(open()).toEqual(["in a"]);
  await act(async () => root.unmount());
});
