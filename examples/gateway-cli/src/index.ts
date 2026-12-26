#!/usr/bin/env bun
/**
 * Example 2: Dynamic Gateway CLI + Local Stdio MCP (Hybrid Mode).
 * Connects to any OAuth 2.1 + dynamic tool catalog gateway configured via environment variables,
 * while merging offline-safe local tools into the same catalog.
 */
import { stdioMcp } from "@myriosx/toolkit/mcp/cli";
import { createGatewayCli, defineTool } from "@myriosx/toolkit/cli";

const appName = process.env.AI_KIT_APP_NAME ?? "company-cli";
const gatewayUrl = process.env.AI_KIT_GATEWAY_URL ?? "http://127.0.0.1:8787";
const oauthIssuer = process.env.AI_KIT_OAUTH_ISSUER ?? gatewayUrl;
const stateDir = process.env.AI_KIT_STATE_DIR ?? `~/.${appName}`;
const scopes = (process.env.AI_KIT_SCOPES ?? "tools.read tools.write offline_access")
  .trim()
  .split(/\s+/)
  .filter(Boolean);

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

const app = createGatewayCli({
  mcp: stdioMcp(),
  name: appName,
  version: "0.1.0",
  description: "Dynamic OAuth 2.1 gateway CLI + Local MCP",
  gateway: gatewayUrl,
  stateDir,
  tools: [localDiag],
  oauth: {
    namespace: appName,
    issuer: oauthIssuer,
    clientId: process.env.AI_KIT_CLIENT_ID,
    clientSecret: process.env.AI_KIT_CLIENT_SECRET,
    staticBearerToken: process.env.AI_KIT_BEARER_TOKEN,
    scopes,
  },
});
const { authManager, runtime } = app;

if (import.meta.main) {
  await app.run();
}

export { app, authManager, runtime };
