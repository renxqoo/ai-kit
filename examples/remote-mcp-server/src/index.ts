/**
 * Example 3: Multi-tenant Remote Streamable HTTP MCP Server powered by `Bun.serve`.
 * Uses stateless `@myriosx/toolkit/core` subpath imports so `bun:sqlite` / `node:fs` are never loaded.
 */
import { createIntrospectionVerifier } from "@myriosx/toolkit/core/auth-bearer";
import { createHttpCatalog } from "@myriosx/toolkit/core/catalog";
import { createRuntime, createRuntimeMetrics } from "@myriosx/toolkit/core/runtime";
import { createLruCacheStore } from "@myriosx/toolkit/core/store";
import { createHttpMcpHandler, serveMcp, type HttpMcpHandlerOptions } from "@myriosx/toolkit/mcp";

import { readConfig } from "./config.js";

const checking = import.meta.main && process.argv.includes("--check-config");
const config = readConfig(process.env, checking || process.env.NODE_ENV === "production");
const { hostname, port, metricsPort, gatewayUrl, oauthIssuer, resourceUrl, introspectionEndpoint } =
  config;
const metrics = createRuntimeMetrics();

const catalog = createHttpCatalog({
  baseUrl: gatewayUrl,
  cache: createLruCacheStore(1000),
  ttlMs: 30_000,
});

const runtime = createRuntime({ catalog, ...config.runtime, plugins: [metrics] });

const options: HttpMcpHandlerOptions = {
  name: config.name,
  version: "0.1.0",
  runtime,
  ...config.mcp,
  mode: "adaptive",
  adaptiveThreshold: 25,
  oauth: {
    resource: resourceUrl,
    authorizationServers: [oauthIssuer],
    scopesSupported: ["tools.read", "tools.write"],
    verifyBearer: createIntrospectionVerifier({
      introspectionEndpoint,
      clientId: config.clientId,
      clientSecret: config.clientSecret,
      expectedResource: resourceUrl,
    }),
  },
};
const running =
  import.meta.main && !checking ? await serveMcp({ ...options, hostname, port }) : undefined;
const mcp = running ?? createHttpMcpHandler(options);

if (checking) {
  await mcp.close();
  console.log("Production configuration validated offline");
} else if (running) {
  const monitor =
    metricsPort === undefined
      ? undefined
      : Bun.serve({
          hostname: "127.0.0.1",
          port: metricsPort,
          fetch(req) {
            if (req.method !== "GET" || new URL(req.url).pathname !== "/metrics")
              return new Response(null, { status: 404 });
            return new Response(metrics.prometheus(), {
              headers: { "content-type": "text/plain; version=0.0.4; charset=utf-8" },
            });
          },
        });
  if (monitor) console.error("Metrics listening on " + monitor.url.href + "metrics");
  console.error("Remote MCP listening on " + running.url.href);
  const shutdown = async () => {
    await mcp.close();
    await monitor?.stop(true);
  };
  process.once("SIGINT", () => void shutdown());
  process.once("SIGTERM", () => void shutdown());
}

export { mcp, runtime, metrics };
