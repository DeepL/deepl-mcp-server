// Runtime smoke test without dev dependencies, so that it also runs on Node.js versions the
// test runner no longer supports, such as the `engines` floor. It starts the server as users
// do, lists its tools and calls one that needs no network access.

import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const transport = new StdioClientTransport({
  command: process.execPath,
  args: ["src/index.mjs"],
  env: { ...process.env, DEEPL_API_KEY: "test-key" },
});
const client = new Client({ name: "smoke-test", version: "1.0.0" });

try {
  await client.connect(transport);

  const { tools } = await client.listTools();
  const names = tools.map(({ name }) => name);
  assert.ok(names.includes("translate-text"), `translate-text missing from ${names}`);
  assert.ok(names.includes("translate-document"), `translate-document missing from ${names}`);

  const result = await client.callTool({ name: "get-writing-styles", arguments: {} });
  assert.notEqual(result.isError, true, JSON.stringify(result));
  assert.ok(result.content.length > 0, "get-writing-styles returned no styles");

  console.log(`Smoke test passed on Node.js ${process.version}: ${names.length} tools`);
} finally {
  await client.close();
}
