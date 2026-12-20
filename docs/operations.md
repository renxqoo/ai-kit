# Connect a service to CLI and MCP

Choose the smallest integration for the service you have. Your project owns the client, authentication, method names, access checks and response mapping. The SDK exposes the operations you register.

| Your starting point                                 | SDK entry                                                                                 |
| --------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| A function or a typed SDK method                    | `defineTool` with Zod and a handler                                                       |
| Several operations with JSON Schemas and one client | `defineService` with an operation list and one dispatch function                          |
| A long-running operation with an ID                 | `defineTask` for start, status, wait and optional cancel                                  |
| A per-user catalog that can change at runtime       | `createRuntime({ catalog, invoker })` with your own `CatalogProvider` and `RemoteInvoker` |
| An existing HTTP tool gateway with OAuth            | `createGatewayCli`                                                                        |

## Reuse an existing client

This example adapts a client whose method is called `Records/FindV2`. Replace `client` with your own implementation. It can call a library, RPC stub, message broker or web API. No gateway or HTTP requests are required by the binding.

```ts
import { createCli, defineService } from "@myriosx/toolkit/cli";

const client = {
  async call(method: string, input: Record<string, unknown>, signal?: AbortSignal) {
    signal?.throwIfAborted();
    return { method, id: input.id };
  },
};

export const records = defineService({
  namespace: "records",
  operations: [
    {
      name: "find",
      method: "Records/FindV2",
      description: "Find a record by ID",
      policy: { mode: "read" },
      inputSchema: {
        type: "object",
        properties: { id: { type: "string", minLength: 1 } },
        required: ["id"],
        additionalProperties: false,
      },
      positionalArgs: ["id"],
    },
  ],
  async invoke(operation, input, ctx) {
    const record = await client.call(operation.method, input, ctx.signal);
    return { data: { id: record.id } };
  },
});

await createCli({ name: "company", tools: records }).run();
```

Save as `cli.ts`. Run `bun cli.ts records find 42` or `bun cli.ts mcp config`. The second command prints the configuration for a local MCP client. Direct MCP calls use `records_find` with `{"id":"42"}`. In meta mode call `invoke_tool` with `{"name":"records.find","input":{"id":"42"}}`.

- `defineService` returns ordinary local tools. Combine clients with `tools: [...records, ...otherTools]`. Give each service a distinct namespace. Only the declared fields of the tool contract appear in discovery. Extra operation fields such as `method` are available to your adapter. Keep credentials in your client. The dispatcher receives the original operation instance, so class methods and identity-based lookups work. Treat registration data as immutable. For per-operation timeouts, set `executionLimit(operation, input)` alongside `invoke` and return `{ timeoutMs }` in milliseconds.
- Use explicit read or write policies. A supported dry run returns a redacted preview without calling the service client. The runtime provides `ctx.auth`, `ctx.channel`, `ctx.traceId`, `ctx.signal`, `ctx.idempotencyKey` and optional `ctx.onProgress`. Forward cancellation and idempotency to the client when supported.
- The public input is a JSON object. Validation uses the same JSON Schema subset as the catalog, including local references, object fields, arrays, types, ranges, enums and composition. Use local references and validate any extra provider constraints in your adapter. Input values are typed as `unknown`. For inferred parameter types and transforms use `defineTool`.
- Return JSON-compatible objects, arrays or null in `data`. Wrap a scalar as `{ data: { value } }`. For files and binary media, return a reference and metadata. For subscriptions, expose bounded reads, cursors or a task. A long-lived byte stream needs an adapter.
- `openWorld` defaults to true on service operations. Set it to false for isolated local computation. This controls the direct MCP annotation independently of whether a local handler or gateway executes the call.

For a separate HTTP MCP process, put the exported tools in a module without `.run()`. Import them into both entries. Use the same runtime configuration and enforce authorization for the calling identity.

```ts
import { createRuntime } from "@myriosx/toolkit/core/runtime";
import { createHttpMcpHandler } from "@myriosx/toolkit/mcp";
import { records } from "./records.js";

const runtime = createRuntime({ tools: records });
const mcp = createHttpMcpHandler({ name: "company", version: "1.0.0", runtime });
const server = Bun.serve({ hostname: "127.0.0.1", port: 3000, fetch: mcp.fetch });
```

This local example has no authentication. Configure the service's access controls before exposing a network endpoint. Close the MCP controller with `await mcp.close()` when stopping the server.

## Results, tasks and repeated writes

You can pass class instances to `defineTool` and `defineTask`. Their callbacks retain the original receiver. Keep registration fields stable after defining a tool.

Pick the smallest contract for the operation. `defineTool` with `{ data }` keeps ordinary results opaque, including business fields called `ok`, `status` and `code`. No backend, tenant model, URL layout or process manager is assumed.

## Classify responses at the integration boundary

If your service reports business failures inside a successful HTTP response, validate the response and map it to `resolveOutcome`. Here the provider documents `accepted`, `reason` and `ticket`. These names belong to this example.

```ts
import { defineTool, resolveOutcome } from "@myriosx/toolkit/core";
import { z } from "zod";

const responseSchema = z.discriminatedUnion("accepted", [
  z.object({ accepted: z.literal(false), reason: z.string() }),
  z.object({ accepted: z.literal(true), ticket: z.string() }),
]);

export const submit = defineTool({
  name: "requests.submit",
  input: z.object({ title: z.string() }),
  policy: { mode: "write", confirmation: "required" },
  async run(ctx, input) {
    const response = await ctx.http.post("/requests", input);
    const body = responseSchema.parse(response.data);
    if (!body.accepted) return resolveOutcome({ state: "failed", message: body.reason });
    if (response.status === 202) return resolveOutcome({ state: "queued", id: body.ticket });
    return { data: { ticket: body.ticket } };
  },
});
```

Pass a base URL to `createRuntime` for relative requests. For catalog tools, pass `invoker: createGatewayInvoker({ mapResponse(response, tool) { ... } })` to `createRuntime` or `createGatewayCli`. Return an outcome for a known contract. Return `undefined` to preserve the existing gateway or REST behavior. Local previews of REST writes send no request and skip the mapper.

Use `resolveOutcome` when the caller expects a finished result. Only `succeeded` returns data. A failure, pending operation or cancellation yields a typed error, nonzero CLI exit and an MCP error. A pending error carries `details.taskId`. Query that ID instead of resubmitting the write.

## Offer asynchronous operations

Use `defineTask` from `@myriosx/toolkit/cli` or `@myriosx/toolkit/core/tool` to bind project handlers. In this example `provider` is your own adapter. Convert vendor states and percent units in that adapter. Authorize each ID for the current tenant and caller, even if the original submission was authorized.

```ts
const tools = defineTask({
  name: "reports",
  input: z.object({ format: z.enum(["csv", "json"]) }),
  policy: { mode: "write", confirmation: "required", dryRun: true },
  start: (ctx, input) => provider.submit(ctx, input),
  status: (ctx, id) => provider.lookup(ctx, id),
  cancel: (ctx, id) => provider.cancel(ctx, id),
});
const app = createCli({ name: "company", tools, mcp: false });
```

| Tool             | Contract                                                                           |
| ---------------- | ---------------------------------------------------------------------------------- |
| `reports.start`  | Submit once. A queued or running snapshot reports acceptance. Store its ID.        |
| `reports.status` | Inspect a single snapshot by ID.                                                   |
| `reports.wait`   | Poll by ID. Return only the final successful data and optional metadata.           |
| `reports.cancel` | Optional confirmed write. Only registered when the provider supports cancellation. |

Each snapshot has a stable, nonblank `id`. Supply one of `queued`, `running`, `succeeded` with structured `data`, `failed` with a public `message`, or `cancelled`. Optional `progress` is a number from 0 to 100. Failed jobs raise an API error. A cancelled snapshot is inspectable, while waiting for it returns `task_cancelled`. No implicit polling occurs on submission. For CI, run the wait tool after a successful submission and check its exit code.

- `intervalMs` defaults to 1000. `timeoutMs` defaults to 60000. The CLI can shorten one wait with `--timeout-ms`. Abort or timeout ends local observation. Explicit remote cancellation is separate. The runtime shares one execution deadline across the status handler, its default HTTP client, credential refresh and retry. The default client combines that signal with any request and `beforeHttp` signals. The first abort stops the request. Forward `ctx.signal` to third-party I/O so it can stop outstanding work.
- Ordinary local tools can also set `executionLimit: () => ({ timeoutMs: 5000 })`. This starts after discovery, validation and invocation checks. It cannot undo committed side effects. Reconcile an interrupted write with the provider before retrying.
- Standalone SDK code can call `waitForTask({ id, status: (id, signal) => ..., onProgress })`. Runtime callers pass `onProgress` to `invoke`. CLI progress goes to stderr in human mode. JSON mode keeps a single result envelope. MCP clients can request numeric progress notifications using a progress token.
- Multiple task families use ordinary tool discovery. They reserve no global flags or business fields. Register their tools under distinct prefixes and combine them using array spread.

## Retrying after a 401

The runtime can refresh credentials once for a catalog request, read or preview. A committed write defaults to one attempt, even when the caller supplies a key. A final write 401 reports `retryable: false`. Check the provider's state before resubmitting a write whose result is uncertain.

Enable automatic replay only when the provider deduplicates **every** side effect for the same principal, operation, input and key.

```ts
const policy = {
  mode: "write",
  confirmation: "required",
  idempotency: "required",
  retryOn401: true,
} as const;
```

An opted-in write requires a valid caller key before it can run. The runtime preserves the normalized key and trace ID for one retry, rejects a change of subject or session, and calls `beforeInvoke` again with the refreshed credentials. Keep this hook safe to repeat. `onSettled` runs once per invocation. A task's start policy applies to submission only. Cancellation remains a separate confirmed write without automatic replay.

## Authorization, receipts and auditing

Pass `plugins` to `createRuntime`, `createCli({ name, tools, plugins })` or `createGatewayCli`. Use `beforeInvoke` to check authorization or verify an approval. Throw a `PolicyError` to block execution. A confirmation flag only indicates caller intent. The authoritative service should enforce the same policy.

`onSettled(record, signal)` observes the invocation after processing. It includes the tool name, channel, trace ID, subject, timestamp, duration, preview flag, success flag and optional error category and subtype. It omits payloads, free-form error messages and tokens. Observers run in parallel with a default wait of 1000 ms each, configurable with `settleTimeoutMs`. A failed observer does not turn a completed write into a retry. This hook is best effort. Use a transactional log in the service for mandatory audit delivery.

The runtime supplies `ctx.idempotencyKey` only for a write that proceeds past preview and confirmation checks. It validates the key, trims outer spaces and uses the same value for the automatic HTTP header on non-GET requests. Explicit headers take precedence for ordinary writes. When `retryOn401` is enabled, the default HTTP client checks the final header after `beforeHttp` and rejects a missing or changed key before sending. When using a custom client, forward the same key on every attempt.

For cooperating callers, `runIdempotent({ store, scope, key, fingerprint, signal }, operation)` serializes operations in one scope and replays successful receipts. Use a stable scope such as `[tenant, subject, operation, resource]`, authorize before lookup and include all behavior-changing parameters in the fingerprint. Only hashes of the key, scope and fingerprint are stored alongside the returned data. Store small JSON-safe references. The default capacity is 100 successful receipts per scope. Evicted keys can run again. An exception stores no receipt.

A memory store coordinates one process. A local file store coordinates processes sharing the same data and locks. A shared service needs a transactional backend and upstream idempotency. A crash between an external mutation and the receipt commit can cause a repeat. Do not nest a transaction on the same key.

See the [runnable local example](../examples/services-cli/README.md) for a client library and four simulated integrations.
