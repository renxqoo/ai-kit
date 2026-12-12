#!/usr/bin/env bun
/**
 * Example 2: Dynamic Gateway CLI + Local Stdio MCP (Hybrid Mode).
 * Connects to any OAuth 2.1 + dynamic tool catalog gateway configured via environment variables,
 * while merging offline-safe local tools into the same catalog.
 */
import { createCli } from "@ai-kit/cli";
import {
  createFileStore,
  createHttpCatalog,
  createOAuth21Manager,
  createRuntime,
  defineTool,
} from "@ai-kit/core";
import { startStdioMcp } from "@ai-kit/mcp";

const appName = process.env.AI_KIT_APP_NAME ?? "company-cli";
const gatewayUrl = process.env.AI_KIT_GATEWAY_URL ?? "http://127.0.0.1:8787";
const oauthIssuer = process.env.AI_KIT_OAUTH_ISSUER ?? gatewayUrl;
const stateDir = process.env.AI_KIT_STATE_DIR ?? `~/.${appName}`;
const scopes = (process.env.AI_KIT_SCOPES ?? "tools.read tools.write offline_access")
  .trim()
  .split(/\s+/)
  .filter(Boolean);

const store = createFileStore({ dir: stateDir });

const authManager = createOAuth21Manager({
  namespace: appName,
  issuer: oauthIssuer,
  resource: gatewayUrl,
  clientId: process.env.AI_KIT_CLIENT_ID,
  clientSecret: process.env.AI_KIT_CLIENT_SECRET,
  staticBearerToken: process.env.AI_KIT_BEARER_TOKEN,
  scopes,
  store,
});

const catalog = createHttpCatalog({
  baseUrl: gatewayUrl,
  cache: store,
  ttlMs: 60_000,
});

const localDiag = defineTool({
  name: "local.env-check",
  description: "Inspect local CLI runtime diagnostics without network access",
  policy: { mode: "read" },
  requireAuth: false,
  async run(ctx) {
    return {
      data: {
        runtime: `bun/${Bun.version}`,
        channel: ctx.channel,
        authenticatedAs: ctx.auth?.subject ?? null,
      },
    };
  },
});

const runtime = createRuntime({
  baseUrl: gatewayUrl,
  catalog,
  tools: [localDiag],
  auth: authManager.resolver,
});

const app = createCli({
  name: appName,
  version: "0.1.0",
  description: "Dynamic OAuth 2.1 gateway CLI + Local MCP",
  runtime,
  authManager,
  async startStdioMcp(signal) {
    const handle = await startStdioMcp({
      name: appName,
      version: "0.1.0",
      runtime,
      mode: "adaptive",
      adaptiveThreshold: 25,
      signal,
    });
    await handle.closed;
  },
});

if (import.meta.main) {
  await app.run();
}

export { app, authManager, runtime };
