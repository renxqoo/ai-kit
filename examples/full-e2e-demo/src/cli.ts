#!/usr/bin/env bun
/**
 * Runnable CLI client wired to the local OAuth 2.1 + Dynamic Tool Gateway.
 *
 * Usage (after starting `bun src/server.ts` in another terminal):
 *   bun src/cli.ts auth login                             # 直接登录（默认浏览器 OAuth 2.1 PKCE）
 *   bun src/cli.ts auth status
 *   bun src/cli.ts tools
 *   bun src/cli.ts describe docs.get
 *   bun src/cli.ts docs list
 *   bun src/cli.ts docs get --id doc-001
 *   bun src/cli.ts orders list --status paid
 *   bun src/cli.ts orders refund --id ord-1001 --reason "duplicate" --dry-run
 *   bun src/cli.ts orders refund --id ord-1001 --reason "duplicate" --yes
 *   bun src/cli.ts auth logout
 */
import { createCli, type CliApp } from "@ai-kit/cli";
import {
  createFileStore,
  createHttpCatalog,
  createOAuth21Manager,
  createRuntime,
  defineTool,
  type OAuth21Manager,
  type ToolRuntime,
} from "@ai-kit/core";
import { startStdioMcp } from "@ai-kit/mcp";

export interface CreateDemoCliOptions {
  gatewayUrl: string;
  stateDir: string;
  clientId?: string;
  openBrowser?: (url: string) => Promise<void> | void;
  deviceInitialPollDelayMs?: number;
}

export function createDemoCli(options: CreateDemoCliOptions): {
  cli: CliApp;
  authManager: OAuth21Manager;
  runtime: ToolRuntime;
} {
  const store = createFileStore({ dir: options.stateDir });

  const authManager = createOAuth21Manager({
    namespace: "demo-e2e",
    issuer: options.gatewayUrl,
    resource: options.gatewayUrl,
    clientId: options.clientId ?? "demo-cli-client",
    scopes: ["tools.read", "tools.write", "offline_access"],
    store,
    openBrowser: options.openBrowser,
    deviceInitialPollDelayMs: options.deviceInitialPollDelayMs,
  });

  const catalog = createHttpCatalog({
    baseUrl: options.gatewayUrl,
    cache: store,
    ttlMs: 60_000,
  });

  // Offline-capable local diagnostic tool (merged into Hybrid catalog; works even before login)
  const localEnvCheck = defineTool({
    name: "local.env-check",
    description: "检查本地 CLI 运行环境与当前登录状态（免登录离线可用）",
    policy: { mode: "read" },
    requireAuth: false,
    async run(ctx) {
      return {
        data: {
          runtime: `bun/${Bun.version}`,
          gatewayUrl: options.gatewayUrl,
          channel: ctx.channel,
          authenticatedAs: ctx.auth?.subject ?? null,
        },
      };
    },
  });

  const runtime = createRuntime({
    baseUrl: options.gatewayUrl,
    catalog,
    tools: [localEnvCheck],
    auth: authManager.resolver,
  });

  const cli = createCli({
    name: "acme",
    version: "0.1.0",
    description: "ai-kit 完整端到端示例 CLI（OAuth 2.1 登录 + 动态工具目录 + 本地 MCP）",
    runtime,
    authManager,
    async startStdioMcp(signal) {
      const handle = await startStdioMcp({
        name: "acme",
        version: "0.1.0",
        runtime,
        mode: "adaptive",
        adaptiveThreshold: 25,
        signal,
      });
      await handle.closed;
    },
  });

  return { cli, authManager, runtime };
}

if (import.meta.main) {
  const gatewayUrl = process.env.AI_KIT_GATEWAY_URL ?? "http://127.0.0.1:8787";
  const stateDir = process.env.AI_KIT_STATE_DIR ?? "~/.ai-kit-demo-e2e";
  const { cli } = createDemoCli({ gatewayUrl, stateDir });
  await cli.run();
}
