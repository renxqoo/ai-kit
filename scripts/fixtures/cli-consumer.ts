/// <reference types="node" />
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createCli, createRuntime } from "@myriosx/toolkit";
import { defineHttpService, defineResource } from "@myriosx/toolkit/cli";
import { z } from "zod";

// This fixture is typechecked and run with no optional peers in node_modules.
const seen: string[] = [];
const api = createServer((request, response) => {
  seen.push(request.method + " " + request.url);
  response.setHeader("content-type", "application/json");
  response.end(JSON.stringify({ id: "42" }));
});
await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", () => resolve()));
try {
  const address = api.address();
  assert.ok(address && typeof address !== "string");
  const tools = defineHttpService({
    name: "users",
    baseUrl: "http://127.0.0.1:" + address.port,
    operations: {
      get: { method: "GET", path: "/users/{id}", input: z.object({ id: z.string() }) },
    },
  });
  const users = defineResource({
    name: "users",
    path: "/users",
    baseUrl: "http://127.0.0.1:" + address.port,
    schema: z.object({ id: z.string(), name: z.string() }),
  });
  const direct = createCli({ name: "company", resources: [users] });
  assert.equal((await direct.runtime.listTools()).tools.length, 5);
  const app = createCli({ name: "direct", runtime: createRuntime({ tools }) });
  await app.run(["users", "get", "--id", "42", "--json"]);
  assert.deepEqual(seen, ["GET /users/42"]);
} finally {
  api.close();
}
