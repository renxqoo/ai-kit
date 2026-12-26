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
import { stdioMcp } from "@myriosx/toolkit/mcp/cli";
import { createGatewayCli, defineTool } from "@myriosx/toolkit/cli";

interface CreateDemoCliOptions {
  gatewayUrl: string;
  stateDir: string;
  clientId?: string;
  openBrowser?: (url: string) => Promise<void> | void;
  deviceInitialPollDelayMs?: number;
}

export function createDemoCli(options: CreateDemoCliOptions) {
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

  const cli = createGatewayCli({
    mcp: stdioMcp(),
    name: "acme",
    version: "0.1.0",
    description: "ai-kit 完整端到端示例 CLI（OAuth 2.1 登录 + 动态工具目录 + 本地 MCP）",
    gateway: options.gatewayUrl,
    stateDir: options.stateDir,
    tools: [localEnvCheck],
    openBrowser: options.openBrowser,
    oauth: {
      namespace: "demo-e2e",
      clientId: options.clientId ?? "demo-cli-client",
      scopes: ["tools.read", "tools.write", "offline_access"],
      deviceInitialPollDelayMs: options.deviceInitialPollDelayMs,
    },
  });
  return { cli, authManager: cli.authManager, runtime: cli.runtime };
}

if (import.meta.main) {
  const gatewayUrl = process.env.AI_KIT_GATEWAY_URL ?? "http://127.0.0.1:8787";
  const stateDir = process.env.AI_KIT_STATE_DIR ?? "~/.ai-kit-demo-e2e";
  const { cli } = createDemoCli({ gatewayUrl, stateDir });
  await cli.run();
}
