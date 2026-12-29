import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { AgentIcon } from "./agent-icon";

it("keeps the ids inside a logo apart, so that hiding one copy does not break the others", () => {
  const markup = renderToStaticMarkup(<><AgentIcon source="antigravity" /><AgentIcon source="antigravity" /></>);
  const ids = [...markup.matchAll(/ id="([^"]+)"/gu)].map(([, id]) => id);
  expect(ids.length).toBeGreaterThan(1);
  expect(new Set(ids).size).toBe(ids.length);
  for (const [, id] of markup.matchAll(/url\(#([^)]+)\)/gu)) expect(ids).toContain(id);
});
