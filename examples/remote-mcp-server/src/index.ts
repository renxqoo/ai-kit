/**
 * Example 3: Multi-tenant Remote Streamable HTTP MCP Server powered by `Bun.serve`.
 * Uses stateless `@myriosx/toolkit/core` subpath imports so `bun:sqlite` / `node:fs` are never loaded.
 */
import { createIntrospectionVerifier } from "@myriosx/toolkit/core/auth-bearer";
import { createHttpCatalog } from "@myriosx/toolkit/core/catalog";
import { createRuntime } from "@myriosx/toolkit/core/runtime";
import { createLruCacheStore } from "@myriosx/toolkit/core/store";
import { createHttpMcpHandler } from "@myriosx/toolkit/mcp";

const rawPort = process.env.PORT ?? "3000";
const port = /^\d+$/.test(rawPort) ? Number(rawPort) : Number.NaN;
if (!Number.isInteger(port) || port < 0 || port > 65535) {
  throw new RangeError(`Invalid PORT "${rawPort}": expected integer 0..65535`);
}

const hostname = process.env.HOST ?? "127.0.0.1";
const gatewayUrl = process.env.AI_KIT_GATEWAY_URL ?? "http://127.0.0.1:8787";
const oauthIssuer = process.env.AI_KIT_OAUTH_ISSUER ?? gatewayUrl;
const resourceUrl = process.env.AI_KIT_MCP_RESOURCE ?? `http://${hostname}:${port}/mcp`;
const introspectionEndpoint =
  process.env.AI_KIT_INTROSPECTION_URL ?? `${oauthIssuer.replace(/\/+$/, "")}/oauth/introspect`;
const stateful = process.env.AI_KIT_MCP_STATEFUL === "true";

const catalog = createHttpCatalog({
  baseUrl: gatewayUrl,
  cache: createLruCacheStore(1000),
  ttlMs: 30_000,
});

const runtime = createRuntime({ catalog });

const mcp = createHttpMcpHandler({
  name: process.env.AI_KIT_APP_NAME ?? "company-mcp",
  version: "0.1.0",
  runtime,
  stateful,
  mode: "adaptive",
  adaptiveThreshold: 25,
  oauth: {
    resource: resourceUrl,
    authorizationServers: [oauthIssuer],
    scopesSupported: ["tools.read", "tools.write"],
    verifyBearer: createIntrospectionVerifier({
      introspectionEndpoint,
      clientId: process.env.AI_KIT_CLIENT_ID,
      clientSecret: process.env.AI_KIT_CLIENT_SECRET,
      expectedResource: resourceUrl,
    }),
  },
});

if (import.meta.main) {
  const server = Bun.serve({
    hostname,
    port,
    fetch: (req) => mcp.fetch(req),
  });
  console.error(`Remote MCP listening on http://${server.hostname}:${server.port}/mcp`);

  const shutdown = async () => {
    await mcp.close();
    await server.stop(true);
    process.exit(0);
  };
  process.once("SIGINT", () => void shutdown());
  process.once("SIGTERM", () => void shutdown());
}

export { mcp, runtime };
