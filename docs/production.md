# Operating a remote MCP service

The [Bun example](../examples/remote-mcp-server/src/index.ts) exposes a gateway catalog through Streamable HTTP. The gateway owns authorization, business effects and idempotency. The example runs stateless by default. Start with one replica and a small set of registered operations.

## Check the configuration

Supply these settings through your deployment's environment and secret store. The values below use example domains. Inject the client secret separately.

```sh
export NODE_ENV=production
export AI_KIT_GATEWAY_URL=https://gateway.example.com
export AI_KIT_OAUTH_ISSUER=https://identity.example.com
export AI_KIT_INTROSPECTION_URL=https://identity.example.com/oauth/introspect
export AI_KIT_MCP_RESOURCE=https://tools.example.com/mcp
export AI_KIT_CLIENT_ID=tools-mcp
export METRICS_PORT=9090

bun install --frozen-lockfile
bun run check:production
bun examples/remote-mcp-server/src/index.ts
```

The [configuration check](../examples/remote-mcp-server/src/config.ts) requires all four HTTPS URLs, a nonempty client ID and `AI_KIT_CLIENT_SECRET`. URLs cannot include credentials, query strings or fragments. The public resource must end in `/mcp`. The check runs the production constructors offline and exits without binding ports, contacting the issuer or printing the configuration. It cannot verify the audience issued by the real provider, network reachability or permissions. With `NODE_ENV=production`, startup enforces the same checks. The example assumes authenticated token introspection.

Bind the application on `HOST` and `PORT` (defaults `127.0.0.1` and `3000`). Terminate TLS at the proxy, preserve the public Host, route the public endpoint to `/mcp` and forward the protected resource metadata route. Production allows only the resource's host and, when supplied, its origin. Configure any additional trusted browser origins explicitly in your own adapter. Disable response buffering for SSE. Set ingress body, connection and idle limits, including for long-lived GET subscriptions. Keep the management ports private.

`GET /healthz` reports process health and the active session count. For readiness, also check the expected catalog and one known read under the intended tenant through your ingress. Set `AI_KIT_MCP_STATEFUL=true` only when session affinity is available. Session IDs, active streams and caches are process-local. A replica restart requires clients to initialize a new session. Keep shared write receipts in the service's durable transaction boundary.

## Size the workload

These are per-instance defaults. Byte settings use integer bytes. Limits at different stages apply independently.

| Setting                              | Default | Scope                                                                   |
| ------------------------------------ | ------: | ----------------------------------------------------------------------- |
| `AI_KIT_MCP_MAX_REQUEST_BYTES`       |   4 MiB | Whole JSON-RPC POST, including Base64 and controls                      |
| `AI_KIT_MCP_MAX_CONCURRENT_REQUESTS` |     256 | POSTs from authentication through completion or stream cancellation     |
| `AI_KIT_MCP_MAX_SESSIONS`            |    1000 | Active and initializing stateful sessions                               |
| `AI_KIT_MCP_SESSION_IDLE_TTL_MS`     | 1800000 | Idle session lifetime                                                   |
| `AI_KIT_MAX_CONCURRENT_INVOCATIONS`  |     512 | Tool invocations, including previews, retries and unfinished handlers   |
| `AI_KIT_MAX_INPUT_BYTES`             |  24 MiB | UTF-8 JSON input, excluding local file contents                         |
| `AI_KIT_MAX_REQUEST_BYTES`           | 256 MiB | Each outbound tool HTTP body, including all files and multipart framing |
| `AI_KIT_MAX_RESPONSE_BYTES`          |  16 MiB | Each tool HTTP response                                                 |
| `AI_KIT_TIMEOUT_MS`                  |   30000 | Default timeout for each tool HTTP request                              |

Set `maxConcurrentRequests` on `createHttpMcpHandler` and `maxConcurrentInvocations` on `createRuntime` to tune the two limits independently. A single HTTP handler accepts up to 256 POSTs by default even when the shared runtime has free slots. The example uses the SDK defaults unless the corresponding environment variables are set. At 256 simultaneous 4 MiB POSTs, request bodies alone can total 1 GiB.

A 16 MiB file takes about 21.34 MiB after Base64 encoding. Account for the rest of the envelope before raising the inbound limit. Allow memory for concurrent requests, decoded JSON, validation, response buffers and runtime overhead. Test with representative payloads and the container's actual memory ceiling. Prefer local streaming for larger files. Configure `executionLimit` on custom handlers and pass `ctx.signal` to the underlying client. A handler that ignores cancellation keeps its runtime slot until it settles.

An oversized HTTP POST returns 413. Capacity exhaustion at HTTP admission returns 503 with `Retry-After`. Runtime failures appear in the tool result as `payload_too_large` or `capacity_exceeded`. Known-size bodies are checked before sending. Arbitrary input streams are metered during transmission, so a backend can receive a prefix. An aborted request cancels that invocation, including when a client cancels a POST event stream. Cancellation cannot undo an accepted write.

## Metrics and recovery

`METRICS_PORT` enables a separate loopback listener at `http://127.0.0.1:9090/metrics` when set to 9090. Leave it unset to disable scraping. In a custom runtime, use `const metrics = createRuntimeMetrics()`, pass `plugins: [metrics]` to `createRuntime` and read `metrics.snapshot()` or `metrics.prometheus()`. The plugin counts terminal invocations including previews and validation failures. Retries count additional handler dispatches, including replays after credential refresh. Counters reset on restart. The fixed histogram has no tenant, argument, tool or error text labels. Collect HTTP status codes at the proxy for rejections before runtime dispatch.

Example PromQL for the five-minute error fraction and p95 latency in seconds follows.

```promql
sum(rate(ai_kit_invocation_errors_total[5m])) / sum(rate(ai_kit_invocations_total[5m]))
histogram_quantile(0.95, sum by (le) (rate(ai_kit_invocation_duration_seconds_bucket[5m])))
```

Track `ai_kit_retries_total`, `ai_kit_capacity_rejections_total`, process RSS and ingress 413/503 counts alongside latency. Set alerts from the service's measured load and error budget. If latency and retries grow together, reduce admission and inspect the failing dependency before increasing concurrency.

After a timeout, disconnect or 5xx during a write, reconcile its status with the backend. The tool result marks the failure non-retryable. Reuse the original key and identical parameters only under a backend deduplication guarantee. The [recovery test](../toolkit/src/core/__tests__/properties/recovery.property.test.ts) reopens a file-backed receipt after losing a response. An external side effect can still commit before the receipt is saved. For crash-safe operation, commit both in the same database transaction or use the backend's idempotency facility.

## Measure upload capacity

Run `bun run bench:uploads` to compare 32, 128 and 512 concurrent callers sharing one file, then 512 callers with a separate file for each worker. Each level runs in a fresh Bun process. The driver alternates 17 MiB raw and multipart bodies, warms up twice per worker and measures another 2,048 transfers. Each worker immediately replaces a completed request. Timing includes the last in-flight transfers. There is no pause or barrier between groups. Use the same host and workload for each build and compare medians across several runs.

The following commands isolate different costs.

```sh
# Consume the same SDK streams in memory without HTTP.
SOAK_MODE=drain SOAK_CONCURRENCY=32,512 SOAK_UPLOADS=2048 bun run verify:production

# Use a separate local file for every worker on a loopback HTTP connection.
BUN_CONFIG_MAX_HTTP_REQUESTS=768 SOAK_CONCURRENCY=512 SOAK_SOURCES=512 \
  SOAK_UPLOADS=2048 bun run verify:production
```

- `SOAK_CONCURRENCY` selects the number of workers. Check `peak` for actual simultaneous requests at the receiver. Client connection limits can reduce that number.
- `SOAK_UPLOADS` selects a fixed measured count and takes precedence over `SOAK_SECONDS`. Each worker needs at least one transfer. `SOAK_SOURCES` defaults to one shared file. The driver creates temporary sparse files of `SOAK_FILE_MIB` MiB each. This workload can benefit from the OS page cache.
- `measuredUploads`, `measuredMiB`, throughput, CPU milliseconds per upload and p50/p95/p99 cover measured work. `invocations` and `uploadedMiB` include warmup. RSS is sampled every 20 ms and at phase boundaries. The client and sink share the same process, CPU and memory. Peak memory includes warmup.
- The SDK limits simultaneous source reads independently of HTTP admission. Four active reads request at most 1 MiB of payload in total. Keeping the 256 KiB chunk size avoids extra open, metadata and read operations on independent files. HTTP buffers and consumer-owned data can still scale with the number of connections.

If throughput plateaus while p95 and RSS increase, reduce simultaneous transfers or distribute them across workers with independent capacity. Validate the chosen load against real storage, network latency, TLS and downstream limits before rollout.

### Local upload comparison

These measurements use Bun 1.5.0-canary.1 (c929efe3e) on a 10-core macOS arm64 host with 16 GiB RAM. Each row reports the median of three runs with the same continuous driver, alternating builds. Each run measured 2,048 uploads after 1,024 warmups. The loopback receiver observed 512 simultaneous requests. All measured transfers completed without errors or retries.

| File sources | Read policy                                  | Uploads/s | P95 (ms) | CPU ms/upload | Peak RSS (MiB) |
| ------------ | -------------------------------------------- | --------: | -------: | ------------: | -------------: |
| One shared   | Open per pull, unbounded reads               |    220.23 |    2,388 |         14.47 |            781 |
| One shared   | Four reads, shared descriptor during overlap |    339.26 |    1,547 |          8.46 |            659 |
| 512 separate | Open per pull, unbounded reads               |    157.07 |    3,371 |         27.49 |            991 |
| 512 separate | Four reads                                   |    181.67 |    3,060 |         20.56 |            512 |

Both builds used `SOAK_MAX_RSS_MIB=1536` for this comparison so that the baseline could complete. One baseline run with separate files reached 1,424 MiB and failed the 256 MiB growth check after all transfers completed. The table includes that run. All six runs with bounded reads stayed within the default peak and growth budgets.

A separate baseline run at 512 callers measured 909 uploads/s draining the shared file stream in process and 235 uploads/s over loopback HTTP. The difference includes the HTTP client, sockets and receiver. Increasing the number of callers can increase buffering and scheduling costs after throughput levels off. The earlier batch driver also waited for the slowest request and counted a 30 ms pause after each batch. Its rates cannot be compared directly with the continuous driver. These results describe local OpenAPI uploads only.

## Release and rollback

1. Run `bun run verify`, `bun run verify:npm` and `bun run verify:production`. The last command uses a temporary file and a loopback HTTP sink. By default it exercises 32 concurrent raw and multipart uploads for 10 seconds after warmup. The [driver](../scripts/verify-production.ts) checks byte counts, concurrency, failures, retries, sampled peak RSS and RSS growth after warmup. The throughput calculation excludes the two warmup transfers per worker. Defaults are 768 MiB peak and 256 MiB growth. Repeat on the target hardware with an explicit budget.

   ```sh
   SOAK_SECONDS=1800 SOAK_CONCURRENCY=64 SOAK_FILE_MIB=17 \
     SOAK_MAX_RSS_MIB=512 SOAK_MAX_GROWTH_MIB=128 bun run verify:production
   ```

2. In staging, use production-shaped data and the intended OAuth provider. Test initialization, tools/list, reads, invalid input, preview, a disposable keyed write and its receipt. Exercise each supported client through the real proxy, including reconnect and cancellation. The [local interoperability test](../toolkit/src/mcp/__tests__/interop.test.ts) covers the SDK over stdio and HTTP, independent JSON-RPC requests and CLI flags.
3. Canary one replica. Compare error rate, p95, retries and memory to the prior release before shifting more traffic. On regression, route traffic back to the previous artifact and configuration. Remove the failing replica from routing and send SIGTERM. The example stops admitting connections and allows up to ten seconds to drain. Allow extra orchestrator grace for cleanup, preserve receipts and reconcile unfinished writes before resuming them.
