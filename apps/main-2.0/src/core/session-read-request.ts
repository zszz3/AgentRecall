import type { z } from "zod";

/** Parses a request to read a Session. An agent only sees the message, so it has to say what to change. */
export function parseReadRequest<Shape extends z.ZodRawShape>(schema: z.ZodObject<Shape>, input: unknown): z.output<z.ZodObject<Shape>> {
  let request = input;
  if (input && typeof input === "object" && "limit" in input) {
    // The search tool calls it `limit`, and agents carry the name over.
    const { limit, ...rest } = input as Record<string, unknown>;
    request = { maxMessages: limit, ...rest };
  }
  const parsed = schema.safeParse(request);
  if (parsed.success) return parsed.data;
  const unknown = parsed.error.issues.flatMap((issue) => issue.code === "unrecognized_keys" ? issue.keys : []);
  const wrong = [...new Set(parsed.error.issues.flatMap((issue) => issue.path.length ? [String(issue.path[0])] : []))];
  const problems = [
    ...(wrong.length ? [`${wrong.join("、")} 缺失或不符合要求`] : []),
    ...(unknown.length ? [`不支持 ${unknown.join("、")}`] : []),
  ];
  throw new Error(`读取参数无效：${problems.join("；") || "需要一个对象"}。可用参数：${Object.keys(schema.shape).join("、")}。`);
}
