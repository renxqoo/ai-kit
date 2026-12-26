# Connect a service to CLI and MCP

Choose the smallest integration for the service you have. Your project owns the client, authentication, method names, access checks and response mapping. The SDK exposes the operations you register.

| Your starting point                                 | SDK entry                                                                                 |
| --------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| A CRUD resource                                     | [`defineResource` or CLI project config](cli.md)                                          |
| REST endpoints with Zod or JSON Schema              | `defineHttpService` with named operations                                                 |
| A local OpenAPI 3.0 or 3.1 document                 | `fromOpenAPI` with an explicit list of operation IDs                                      |
| A function or a typed SDK method                    | `defineTool` with Zod and a handler                                                       |
| Several operations with JSON Schemas and one client | `defineService` with an operation list and one dispatch function                          |
| A long-running operation with an ID                 | `defineTask` for start, status, wait and optional cancel                                  |
| A per-user catalog that can change at runtime       | `createRuntime({ catalog, invoker })` with your own `CatalogProvider` and `RemoteInvoker` |
| An existing HTTP tool gateway with OAuth            | `createGatewayCli`                                                                        |

## Bind REST endpoints

Save the following as `cli.ts` in a project with `@myriosx/toolkit` and `zod@^4`. Set `API_BASE` to a service with a `/users/{id}` endpoint, or run the mock included with the HTTP starter. The CLI validates the arguments locally and sends the HTTP request directly to the service. You can generate this setup with `bun run create my-cli --template http --cli-only` from the workspace root.

```ts
import { createCli, defineHttpService } from "@myriosx/toolkit/cli";
import { z } from "zod";

const tools = defineHttpService({
  name: "users",
  baseUrl: process.env.API_BASE ?? "http://127.0.0.1:8787",
  timeoutMs: 5000,
  retries: 1,
  operations: {
    get: {
      method: "GET",
      path: "/users/{id}",
      input: z.strictObject({ id: z.string().min(1) }),
      positionalArgs: ["id"],
    },
    update: {
      method: "PATCH",
      path: "/users/{id}",
      query: ["notify"],
      input: z.strictObject({
        id: z.string().min(1),
        name: z.string(),
        notify: z.boolean().optional(),
      }),
      policy: { mode: "write", confirmation: "required", dryRun: true },
    },
  },
});

await createCli({ name: "company", tools }).run();
```

```sh
bun cli.ts users get 42 --json
bun cli.ts users update --id 42 --name Ada --notify --dry-run
```

The preview shows a PATCH to `/users/42`, a query of `{"notify":true}` and the JSON body `{"name":"Ada"}`. It resolves no service headers and issues no HTTP request. Review a preview before using `--yes`. The sample mock handles reads only.

- Each operation takes one Zod object in `input` or an object schema in `inputSchema`. Omitting both accepts an empty object. A path placeholder consumes a scalar field. GET and DELETE send the rest as query parameters by default. POST, PUT and PATCH send JSON. Use `payload: "body"` on DELETE for a JSON body, or `payload: "query"` for query-only writes. With `bodyField: "body"`, non-path fields outside `body` go to the query.
- GET defaults to a read. Without an explicit policy, all other supported methods require confirmation and support local dry runs. Supplying `policy` replaces the default. Pass idempotency keys through invocation controls. Configure a provider-specific header with `policy.idempotencyHeader`. Use `policy.sensitiveFields` with input JSON pointers for previews and hooks.
- Service and operation headers merge case-insensitively, with operation values taking priority. A header map can also be a function of the execution context. Configure one authentication method per service. Examples include `auth: { type: "apiKey", header: "X-API-Key", value: () => process.env.API_KEY! }` and `auth: { type: "bearer", token: () => process.env.API_TOKEN! }`. For `auth: { type: "oauth" }`, configure the runtime's existing auth resolver with credentials intended for this service. OAuth refresh stays with the resolver. Supply environment variables separately to MCP processes.
- `timeoutMs` covers execution, backoff and credential refresh. `retries` allows zero to three extra GET attempts for retryable network and server errors. The default is zero. One invocation shares the budget across credential refresh. Each retry runs `beforeInvoke` again. Automatically classified HTTP errors honor a JSON `retryable: false` even when a successful response would be read as text or bytes. The service retry setting never repeats a write. [Write replay on 401](#retrying-after-a-401) is a separate opt-in.
- Raw REST objects and arrays remain intact. An empty response produces `null`, and a scalar becomes `{ value }`. HTTP errors retain the shared HTTP classification. An operation can override the service's `mapResponse`, `timeoutMs` and `retries`.

For standard cursor pagination, use `pagination: { cursor: "after", items: "records", nextToken: "next" }`. The service sends a query such as `?after=007`, reads the result array from `records`, and publishes `next` as `meta.pagination.nextToken`. A missing or null response cursor ends pagination. Declare the public input as `nextToken: z.string().optional()` for a hand-written list operation. OpenAPI import maps the configured provider query name automatically. A service default applies to GET operations with a `nextToken` field. Set `pagination: false` to opt out on one operation.

For more complex responses, return a tool outcome from `mapResponse`. Returning `undefined` keeps the configured pagination or raw response mapping. For a provider returning `{ rows, cursor }`, declare `nextToken: z.string().optional()` on the list operation and use a response mapper like this one. The provider in this example accepts the next cursor in a query parameter named `nextToken`. Run the CLI with `--all` to follow pages. A failed result can also represent an application error in an HTTP 200 response.

```ts
import type { HttpServiceSettings } from "@myriosx/toolkit";
import { z } from "zod";

const pages: HttpServiceSettings = {
  mapResponse({ data }) {
    const page = z
      .object({ rows: z.array(z.unknown()), cursor: z.string().optional() })
      .safeParse(data);
    if (!page.success) return { state: "failed", message: "Invalid service response" };
    const { rows, cursor } = page.data;
    return {
      state: "succeeded",
      data: rows,
      meta: { pagination: { complete: cursor === undefined, nextToken: cursor } },
    };
  },
};
```

## Import selected OpenAPI operations

```ts
import { createCli, fromOpenAPI } from "@myriosx/toolkit";

const tools = fromOpenAPI({
  name: "users",
  spec: new URL("./openapi.yaml", import.meta.url),
  baseUrl: "https://api.example.com/v1",
  include: ["getUser", "createUser"],
  overrides: {
    getUser: { name: "get", positionalArgs: ["id"] },
    createUser: {
      name: "create",
      policy: { mode: "write", confirmation: "required", dryRun: true },
    },
  },
});

await createCli({ name: "company", tools }).run();
```

Pass a parsed document, a local JSON or YAML path, or a file URL. A string path is relative to the working directory. Using `import.meta.url` also works when an MCP client launches the CLI elsewhere. Only the exact operation IDs in the nonempty `include` list are registered, in that order. A missing, duplicate or ambiguous selection fails at startup. The importer also checks resolvable external Path Items for duplicate IDs. When the local paths already supply the entire selection, unresolved external Path Items can be skipped. A custom loader can still be called and its exceptions propagate. By default `getUser` becomes `get-user`. Use `overrides` for a different name, policy, positional arguments or response mapping.

The importer handles a subset of [OpenAPI 3.0](https://spec.openapis.org/oas/v3.0.4.html) and [3.1](https://spec.openapis.org/oas/v3.1.1.html).

Use GET, POST, PUT, PATCH or DELETE. Supply an explicit `baseUrl` with headers or authentication. Otherwise the first concrete server URL from the operation, path or document is used, in that order. Supply the resolved URL for server variables. Authentication, response validation and response mappings stay under your control.

### Resolve external schemas

Use trusted specifications. A local document can reference other JSON and YAML files. Each relative `$ref` is resolved from the file containing it, including nested references such as `../schemas/user.yaml#/User`. Use `baseDir` for a parsed object with relative file references. Each registration call caches documents by absolute URL. The importer follows unconditional `$ref` and `allOf` declarations when excluding `readOnly` properties. Fields inside an alternative apply within that branch. References needed by the input become local JSON Pointers in the published tool schema, including recursive types.

For remote references, supply parsed documents synchronously through `resolveDocument`. To resolve a remote root the same way, pass its URL as a `URL` object. Return `undefined` to allow the local reader to handle a local file. The importer performs no network requests. For example, preload a document under the same URL used in the specification.

```ts
const documents = new Map([
  ["https://schemas.example.com/id.json", { type: "string", minLength: 1 }],
]);
const tools = fromOpenAPI({
  spec: new URL("./openapi.yaml", import.meta.url),
  include: ["getUser"],
  baseUrl: "https://api.example.com",
  resolveDocument: (url) => documents.get(url.href),
});
```

### Choose parameters and request bodies

Operation parameters override path-level declarations with the same name and location. Omit absent optional fields. Path and query parameters must use distinct tool input names.

| OpenAPI declaration                                   | Input and encoding                                                                                                                      |
| ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| Path `simple`, `label`, `matrix`                      | Scalars, arrays or flat objects with `explode` controlling separators                                                                   |
| Query `form`                                          | Repeated array values and expanded object keys by default. Set `explode: false` for comma-separated values                              |
| Query `deepObject`, `spaceDelimited`, `pipeDelimited` | Flat bracketed object fields or delimited collections. Use a JSON `content` parameter for nested data                                   |
| `application/json` or `application/*+json`            | Object body. Server-owned `readOnly` fields are excluded from required inputs and rejected if supplied                                  |
| `application/x-www-form-urlencoded`                   | Object body. Per-field `encoding` uses the same styles as query fields                                                                  |
| `multipart/form-data`                                 | Named parts. File arrays repeat the same name. Object parts default to JSON. Set `encoding.<field>.contentType` to specify a media type |
| `application/octet-stream` or a binary media schema   | A single `file` field supplies raw bytes                                                                                                |
| `application/xml`, `text/xml` or `application/*+xml`  | A named object encoded as UTF-8 XML, with attributes, prefixes and arrays                                                               |
| `text/plain` with a string schema                     | A `body` field supplies literal text                                                                                                    |

The importer chooses `application/json` when present, otherwise it uses the sole declared media type. For a different choice or multiple non-JSON alternatives, set `overrides: { upload: { contentType: "multipart/form-data" } }`. Ambiguous or unsupported selections fail during registration.

A required object body without path or query parameters exposes its fields directly. For mixed or optional object bodies use `--id 42 --body '{"name":"Ada"}'` or send `{"id":"42","body":{"name":"Ada"}}`. Omitting `body` sends no optional body. Use `allowReserved` to preserve characters such as `/` and `?` in query values. The encoder protects field boundaries, literal plus signs and fragments. Distinct fields that expand to the same key fail validation. A `pipeDelimited` value containing a literal pipe would be ambiguous and is rejected.

### Upload files

For an operation named `upload` registered without a namespace and with a required multipart body, declare a file as `{ type: string, format: binary }`. Declare multiple files as `{ type: array, items: { type: string, format: binary } }`. Local CLI flags accept `@path` only for declared upload fields. Repeat flags for arrays. For a mixed operation, use a nested flag such as `--body '{"file":"@./report.pdf"}'`.

```sh
company upload --file @./report.pdf --dry-run --json
company upload --file @./report.pdf --attachments @./a.png --attachments @./b.png --yes
```

The CLI streams local files from `@path`. In application code, use `uploadFile` for the same behavior. Both raw binary and multipart bodies support this input.

```ts
import { createRuntime, fromOpenAPI, uploadFile } from "@myriosx/toolkit";

const runtime = createRuntime({
  tools: fromOpenAPI({
    spec: new URL("./openapi.yaml", import.meta.url),
    include: ["upload"],
    baseUrl: "https://api.example.com",
  }),
});
const result = await runtime.invoke({
  tool: "upload",
  input: { file: uploadFile("./report.pdf", "application/pdf") },
  confirmed: true,
});
```

Keep the source file unchanged until the invocation finishes. A preview checks local metadata without reading file contents. Execution reads up to 256 KiB at a time. Runtimes sharing the same loaded SDK module can issue up to four concurrent source reads in total. Subsequent pulls join a FIFO queue and allocate their buffer only when a slot becomes available. Waiting for the transport to request more data uses no read slot. Concurrent calls using the same `uploadFile` value can share the open file descriptor during overlapping reads. Each request owns its offset and its bytes. Changes to the file's identity, size or timestamps stop the upload. An authorized retry after a 401 starts reading at byte zero. The service may already have received earlier chunks when an upload stops.

The SDK, MCP and CLI `--input` also take the same JSON data. Provide a filename without directory components, standard Base64 with padding as needed, and an optional media type.

```json
{ "file": { "filename": "note.txt", "base64": "SGVsbG8=", "contentType": "text/plain" } }
```

A single declared part media type takes precedence over the supplied type. With a list such as `image/jpeg, image/png`, supply a matching `contentType` or omit it to use the first type. For OpenAPI 3.1, an image, audio, video, PDF, ZIP or octet-stream request can also supply raw bytes without a schema. Files and other repeated parts must have at least one value when present.

The 16 MiB per-file limit applies to decoded Base64 inputs. Transport and parser limits can be lower. Local file streams share the outbound body limit (256 MiB by default) across all parts and framing. A binary file schema cannot apply string constraints such as `pattern` or `maxLength` to the upload object. Registration rejects these rules, including on array items and references. File references stay in the current process. MCP and JSON documents cannot request reads from the server filesystem. Previews and the `redactedInput` hook field mask file contents and filenames.

### Send XML requests

Select an XML media type in the specification or through `overrides`. The toolkit uses `overrides.<operationId>.xmlRoot`, then the schema's `xml.name`, then the referenced component name for the document element. Give an inline object an explicit root. Clients continue sending structured tool input.

```yaml
requestBody:
  required: true
  content:
    application/xml:
      schema:
        type: object
        xml: { name: order }
        required: [id, tags]
        properties:
          id: { type: string, xml: { attribute: true } }
          tags:
            type: array
            xml: { wrapped: true }
            items: { type: string, xml: { name: tag } }
```

For example, `{"id":"42","tags":["A&B","C"]}` produces `<order id="42"><tags><tag>A&amp;B</tag><tag>C</tag></tags></order>`. Set `xml.namespace` to an absolute URI and `xml.prefix` for a qualified name. For a multipart object part, set `encoding.<field>.contentType` to `application/xml` and give its schema an `xml.name` or reference a named component. For a multipart array, each item becomes a separate part named by the form field and its XML document uses the item schema. The same encoder handles standalone requests and parts. Unwrapped arrays must be nonempty. Omit optional values instead of passing XML nulls. Use `format: binary` to upload an existing XML file byte for byte. XML responses are returned as text and can be handled by `mapResponse`.

OpenAPI header parameters are disabled by default. Set `allowHeaderParams: true` to import non-privileged headers with simple serialization. For a hand-written HTTP operation, `headerFields: { revision: "X-Revision" }` sends the `revision` input as a header and excludes it from the body and query. Configure credentials separately using service authentication. A service that requires a query key can use `auth: { type: "query", param: "api_key", value: () => process.env.API_KEY! }`.

Use `defineService` or `defineTool` for cookies, custom part headers, mixed XML content, XML variants using `oneOf` or `anyOf`, dynamic schema references or provider-specific constraints that require application code.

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

Save as `cli.ts` and run `bun cli.ts records find 42`. To expose these records over stdio, [attach the optional adapter](mcp.md#enable-mcp-in-a-cli). Then `bun cli.ts mcp config` prints the configuration for a local MCP client. Direct MCP calls use `records_find` with `{"id":"42"}`. In meta mode call `invoke_tool` with `{"name":"records.find","input":{"id":"42"}}`.

- `defineService` returns ordinary local tools. Combine clients with `tools: [...records, ...otherTools]`. Give each service a distinct namespace. Only the declared fields of the tool contract appear in discovery. Extra operation fields such as `method` are available to your adapter. Keep credentials in your client. The dispatcher receives the original operation instance, so class methods and identity-based lookups work. Treat registration data as immutable. For per-operation timeouts, set `executionLimit(operation, input)` alongside `invoke` and return `{ timeoutMs }` in milliseconds.
- Use explicit read or write policies. A supported dry run returns a redacted preview without calling the service client. The runtime provides `ctx.auth`, `ctx.channel`, `ctx.traceId`, `ctx.signal`, `ctx.idempotencyKey` and optional `ctx.onProgress`. Forward cancellation and idempotency to the client when supported.
- The public input is a JSON object. Only fields declared unconditionally in `properties` generate CLI flags. Use `--input` for dynamic keys. Input values are typed as `unknown`. For inferred types, defaults, refinements and transformations use `defineTool`.
- Return JSON-compatible objects, arrays or null in `data`. Wrap a scalar as `{ data: { value } }`. For files and binary media, return a reference and metadata. For subscriptions, expose bounded reads, cursors or a task. A long-lived byte stream needs an adapter.
- `openWorld` defaults to true on service operations. Set it to false for isolated local computation. This controls the direct MCP annotation independently of whether a local handler or gateway executes the call.

### Input validation

Declare identifiers as strings when leading zeros matter or values can exceed ±9,007,199,254,740,991. CLI integer arguments and integral HTTP path values outside the safe range fail before dispatch. JSON parsing still uses JavaScript numbers. The shared compiler evaluates `multipleOf` exactly on their shortest decimal spellings, so `0.29` is a multiple of `0.01`. It cannot recover digits lost during parsing.

[One Ajv compiler](../toolkit/src/core/tool/schema-compiler.ts) uses JSON Schema draft 2020-12 with `ajv-formats` across SDK calls, CLI candidates, MCP and OpenAPI operations. Validation leaves types, defaults and unknown fields untouched. Zod declarations still run their application-specific parser after the JSON input passes. An explicit `z.coerce.number()` also accepts decimal text, including an optional sign and exponent. Zod checks bounds and integer constraints after conversion. Plain numeric schemas require numbers. For Zod formats with a generated pattern and an incompatible or missing Ajv format, the published schema uses the pattern and Zod performs its own final check. The compiler accepts overlapping properties and patterns, partial tuples and constraints in composed branches. See [Ajv strict mode](https://ajv.js.org/strict-mode.html) for the underlying checks.

Use local JSON Pointer references and `$defs`. Resolve external OpenAPI references during import. Unknown keywords and formats, missing references, same-location reference cycles, dynamic references, nested resource IDs and asynchronous schemas fail registration or catalog loading. Recursive child objects and array items are supported. For OpenAPI 3.1 use a null type union. For 3.0 the importer translates `nullable` and boolean exclusive bounds. Content annotations alone do not decode or validate file bytes. The [upload adapter](#upload-files) checks actual file representations. Only register schemas from trusted sources and review their complexity before deployment.

See the [deployment guide](production.md) for limits, configuration checks, metrics, failure recovery and rollout.

### Share a runtime across entry points

For a separate HTTP MCP process, put the exported tools in a module without `.run()`. Import them into both entries. Use the same runtime configuration and enforce authorization for the calling identity.

```ts
import { createRuntime } from "@myriosx/toolkit/core/runtime";
import { createHttpMcpHandler } from "@myriosx/toolkit/mcp";
import { records } from "./records.js";

const runtime = createRuntime({ tools: records });
const mcp = createHttpMcpHandler({ name: "company", version: "1.0.0", runtime });
const server = Bun.serve({ hostname: "127.0.0.1", port: 3000, fetch: mcp.fetch });
```

This local example has no authentication. Configure the service's access controls before exposing a network endpoint.

Call the names in the current `tools/list` response. A direct tool named `orders.list` is called as `orders_list`. When the listing exposes meta tools, call `invoke_tool` with `name: "orders.list"`. Refresh the listing if the catalog switches modes.

Call `await mcp.close()` when stopping the server. Repeated calls share the same shutdown. Both modes reject new MCP requests and interrupt pending authentication with HTTP 503 and `server_shutting_down`. Health and metadata endpoints remain available.

An already dispatched stateless call may finish. Closing the controller releases stateful sessions, event streams and timers. A pending stateful JSON response returns HTTP 503 with `retryable: false` if the controller shuts down (`server_shutting_down`) or the session is deleted (`session_closed`). A write may already have taken effect. Check the outcome before retrying.

## CLI input and result limits

A cancelled pipe read returns a `network/cancelled` error and exit code 4. Implement `CliIo.stdin.readAll(signal)` so the reader releases its resources on cancellation. The CLI stops waiting even if an injected reader ignores the signal.

For a paginated read, `--all` collects up to 50 pages by default and `--all=N` accepts 1 through 100. The combined compact JSON data array is limited to 16 MiB in UTF-8, including brackets and commas. Exceeding the limit stops fetching, returns `validation/payload_too_large` with exit code 2 and writes no partial output. For larger results, use single-page `--json` calls with the same filters and pass each `meta.pagination.nextToken` to `--next-token` until complete.

## Page through MCP tool search

In meta mode, including adaptive mode above its threshold, `search_tools` returns up to 25 matches by default. Set `limit` to an integer from 1 through 100. Both summaries and full descriptors (`verbose: true`) follow catalog order.

For example, start with `{"query":"list","group":"orders","limit":10}`. Read `meta.count` for this page and `meta.pagination.total` for all matches. While `meta.pagination.complete` is false, copy `meta.pagination.nextToken` into `cursor` on the next call.

```json
{ "query": "list", "group": "orders", "limit": 10, "cursor": "<previous nextToken>" }
```

Keep `query` and `group` unchanged. You can change `limit` or `verbose`. The last page and empty results omit `nextToken`. If the catalog version, ordered matching names or adaptive exposure mode changes, the cursor becomes invalid. For `invalid_argument` with `details.param` equal to `cursor`, refresh `tools/list` and restart discovery. Clients that previously expected all results in one response should follow this loop.

If a forced refresh on the first page switches adaptive mode to direct tools, the search returns `tool_not_found`. Call `tools/list` for the current tools. Adaptive mode reserves the `ai-kit:search:v1:` cursor prefix on `search_tools` so a continuation cannot accidentally invoke a business tool named `search.tools` after a mode change.

## Results, tasks and repeated writes

You can pass class instances to `defineTool` and `defineTask`. Their callbacks retain the original receiver. Keep registration fields stable after defining a tool.

Pick the smallest contract for the operation. `defineTool` with `{ data }` keeps ordinary results opaque, including business fields called `ok`, `status` and `code`. No backend, tenant model, URL layout or process manager is assumed.

The SDK, CLI and MCP share the final JSON representation after `afterInvoke`. Return an object, array or null for `data` and an optional object for `meta`. The runtime applies `toJSON`, omits undefined object properties and drops empty metadata. Use plain JSON values and finite numbers. Convert `BigInt` IDs to strings and collections such as `Map` to objects or arrays. Cycles, unsupported values and undefined array elements cause a non-retryable `internal/contract_violation`. A write may already have taken effect when its result fails serialization. Check the provider before resubmitting it.

When a tool throws an `AiKitError`, SDK callers can inspect its original `details`. Error serialization and CLI rendering omit the entire optional `details` field if it cannot be read or encoded as a JSON object. The primary error, retry guidance and CLI exit code are preserved.

The buffered HTTP client applies one timeout across a fetch and its body read. A custom fetch should honor its signal to release resources. `maxResponseBytes` defaults to 16 MiB and must be a nonnegative safe integer. An oversized body fails with `response_too_large` even when stream cleanup is slow.

## HTTP response and stream options

Set `responseType` on an HTTP service or operation to `json` (default), `text` or `bytes`. The default mapper represents bytes as `{ contentType, bytes, base64 }`. Set `includeResponseHeaders: true` to include upstream status and headers in result metadata. Use it only when those headers are suitable for every caller. A custom `mapResponse` controls its own metadata.

For a streaming endpoint, consume `ctx.http.stream()` in an SDK tool or use `createHttpClient` directly. Return a bounded result from the tool.

```ts
import { createHttpClient } from "@myriosx/toolkit/core/http";

const http = createHttpClient({ baseUrl: "https://api.example.com" });
const feed = await http.stream({
  method: "GET",
  path: "/changes",
  timeoutMs: 5000,
  idleTimeoutMs: 15000,
  maxEvents: 100,
});
try {
  for await (const event of feed.sse()) {
    if (event.event === "done") break;
    console.log(event.data);
  }
} finally {
  await feed.close();
}
```

Choose one reader per response from `bytes()`, `text()`, `sse()` or `ndjson()`. The connection deadline ends at the headers. The idle timeout defaults to 30 seconds and the stream byte limit defaults to 64 MiB. `parseSseStream` and `parseNdjsonStream` also accept an existing asynchronous byte source. `parseRetryAfterMs` converts a delay or HTTP date into milliseconds. `probeWebSocket` measures a WebSocket exchange. Custom handshake headers require a runtime that supports them.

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
const app = createCli({ name: "company", tools });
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

An opted-in write requires a valid caller key and cloneable input before it can run. Use plain JSON values. Each attempt starts from a separate copy of the validated input. Zod transforms run once. Buffer values retain their type across attempts. Avoid shared memory, getters returning objects and custom instances that lose their prototype during cloning. Such inputs fail with `invalid_argument` before dispatch. The runtime preserves the normalized key and trace ID for one retry, rejects a change of subject or session, and calls `beforeInvoke` again with the refreshed credentials. Keep this hook safe to repeat. `onSettled` runs once per invocation. A task's start policy applies to submission only. Cancellation remains a separate confirmed write without automatic replay.

## Authorization, receipts and auditing

Pass `plugins` to `createRuntime`, `createCli({ name, tools, plugins })` or `createGatewayCli`. Use `beforeInvoke` to check authorization or verify an approval. Throw a `PolicyError` to block execution. A confirmation flag only indicates caller intent. The authoritative service should enforce the same policy.

`onSettled(record, signal)` observes the invocation after processing. It includes the tool name, channel, trace ID, subject, timestamp, duration, dispatch count (`attempts`), preview flag, success flag and optional error category and subtype. It omits payloads, free-form error messages and tokens. Observers run in parallel with a default wait of 1000 ms each, configurable with `settleTimeoutMs`. A failed observer does not turn a completed write into a retry. This hook is best effort. Progress and HTTP trace notifications are also best effort. The runtime does not wait for their promises. Use a transactional log in the service for mandatory audit delivery.

The runtime supplies `ctx.idempotencyKey` only for a write that proceeds past preview and confirmation checks. It validates the key, trims outer spaces and uses the same value for the automatic HTTP header on non-GET requests. Explicit headers take precedence for ordinary writes. When `retryOn401` is enabled, the default HTTP client checks the final header after `beforeHttp` and rejects a missing or changed key before sending. When using a custom client, forward the same key on every attempt.

For cooperating callers, `runIdempotent({ store, scope, key, fingerprint, signal }, operation)` serializes operations in one scope and replays successful receipts. Use a stable scope such as `[tenant, subject, operation, resource]`, authorize before lookup and include all behavior-changing parameters in the fingerprint. Only hashes of the key, scope and fingerprint are stored alongside the returned data. Store small JSON-safe references. The default capacity is 100 successful receipts per scope. The first result and replays use the same JSON snapshot. Dates become strings, undefined object fields are omitted, and invalid output fails before a receipt is stored. Check the provider before repeating a failed write. Evicted keys can run again. An exception stores no receipt.

A memory store coordinates one process. A local file store coordinates processes sharing the same data and locks. A shared service needs a transactional backend and upstream idempotency. A crash between an external mutation and the receipt commit can cause a repeat. Do not nest a transaction on the same key.

See the [runnable local example](../examples/services-cli/README.md) for a client library and four simulated integrations.
