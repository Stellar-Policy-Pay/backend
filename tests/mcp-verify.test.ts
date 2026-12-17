import { expect, test } from "vitest";

test("the offline MCP verification script completes against its in-memory server", async () => {
  await import("../mcp/verify.js");
  expect(true).toBe(true);
});
