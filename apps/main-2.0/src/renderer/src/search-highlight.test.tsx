import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { HighlightedSearchText, searchHighlightTerms } from "./search-highlight";

it("highlights individual Han characters while requiring quotes for single Latin letters", () => {
  const terms = searchHighlightTerms('搜 𠀀 a "b"');
  const html = renderToStaticMarkup(<HighlightedSearchText text="搜𠀀ab" terms={terms} />);
  expect(html).toBe("<mark>搜</mark><mark>𠀀</mark><span>a</span><mark>b</mark>");
});
