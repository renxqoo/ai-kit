import { strict as assert } from "node:assert";
import {
  createCli,
  createRuntime,
  createMcpServer,
  defineTool,
  defineTask,
  defineService,
} from "@myriosx/toolkit";
import * as core from "@myriosx/toolkit/core";
import * as cli from "@myriosx/toolkit/cli";
import * as mcp from "@myriosx/toolkit/mcp";
import { startLoopbackCallbackServer } from "@myriosx/toolkit/core/auth";
import { withSqliteLock } from "@myriosx/toolkit/core/store-local";
import { z } from "zod";

assert.equal(defineTool, core.defineTool);
assert.equal(defineTool, cli.defineTool);
assert.equal(createRuntime, core.createRuntime);
assert.equal(createCli, cli.createCli);
assert.equal(createMcpServer, mcp.createMcpServer);

for (const entry of process.argv.slice(2)) await import(entry);

if (!process.versions.bun) {
  assert.throws(() => startLoopbackCallbackServer({ expectedState: "test" }), {
    subtype: "bun_required",
  });
  await assert.rejects(
    withSqliteLock(".", "test", () => {}),
    { subtype: "bun_required" },
  );
}

const tool = defineTool({
  name: "hello.greet",
  input: z.object({ name: z.string() }),
  run: (_, input) => {
    // @ts-expect-error A missing type declaration would silently turn this into any.
    const _invalid: number = input.name;
    return { data: { greeting: input.name.toUpperCase() } };
  },
});
const tasks = defineTask({
  name: "jobs",
  input: z.object({ title: z.string() }),
  start: (_, input) => {
    // @ts-expect-error The input must stay typed across the published declarations.
    const _wrong: number = input.title;
    return { state: "queued", id: input.title };
  },
  status: (_, id) => ({ state: "succeeded", id, data: { id } }),
});
const service = defineService({
  namespace: "library",
  operations: [
    {
      name: "find",
      method: "FindByKey",
      policy: { mode: "read" },
      inputSchema: { type: "object" },
    },
  ],
  executionLimit(operation, input) {
    const method: "FindByKey" = operation.method;
    assert.equal(method, "FindByKey");
    return { timeoutMs: Number(input.timeoutMs ?? 1000) };
  },
  invoke(operation, input) {
    const method: "FindByKey" = operation.method;
    // @ts-expect-error Unknown JSON values must be narrowed before use.
    const _invalid: string = input.key;
    return { data: { method, key: input.key } };
  },
});
const app = createCli({
  name: "demo",
  runtime: createRuntime({ tools: [tool, ...tasks, ...service] }),
});
const found = await app.runtime.invoke({ tool: "library.find", input: { key: 42 } });
assert.ok(found.ok);
assert.deepEqual(found.data, { method: "FindByKey", key: 42 });
const done = await app.runtime.invoke({ tool: "jobs.wait", input: { id: "123" } });
assert.ok(done.ok);
assert.deepEqual(done.data, { id: "123" });
await createMcpServer(app, "mcp-stdio").close();
await app.run(["hello", "greet", "--name", "Ada", "--json"]);
