import { expect, it } from "vitest";
import { z } from "zod";
import { parseReadRequest } from "./session-read-request";

const schema = z.object({ sessionKey: z.string().min(1), offset: z.number().int().min(0).default(0), maxMessages: z.number().int().min(1).max(200).default(40) }).strict();

it("takes the limit that agents carry over from the search tool", () => {
  expect(parseReadRequest(schema, { sessionKey: "a", limit: 5 })).toEqual({ sessionKey: "a", offset: 0, maxMessages: 5 });
  expect(parseReadRequest(schema, { sessionKey: "a", limit: 5, maxMessages: 7 })).toEqual({ sessionKey: "a", offset: 0, maxMessages: 7 });
});

it("names the parameters that are wrong and the ones there are", () => {
  expect(() => parseReadRequest(schema, { session_id: "a", query: "x" })).toThrow(
    "读取参数无效：sessionKey 缺失或不符合要求；不支持 session_id、query。可用参数：sessionKey、offset、maxMessages。",
  );
  expect(() => parseReadRequest(schema, { sessionKey: "a", limit: 500 })).toThrow("读取参数无效：maxMessages 缺失或不符合要求。可用参数：");
});
