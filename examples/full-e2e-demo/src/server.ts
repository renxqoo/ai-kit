#!/usr/bin/env bun
/**
 * Interactive local sandbox server launching BOTH:
 * 1. Local OAuth 2.1 Authorization Server + Dynamic Tool Gateway (default http://127.0.0.1:8787)
 * 2. Multi-tenant Remote Streamable HTTP MCP Server using local ES256 JWKS verification (default http://127.0.0.1:3000/mcp)
 */
import { createJwksBearerVerifier } from "@myriosx/toolkit/core/auth-bearer";
import { createHttpCatalog } from "@myriosx/toolkit/core/catalog";
import { createRuntime } from "@myriosx/toolkit/core/runtime";
import { createLruCacheStore } from "@myriosx/toolkit/core/store";
import { createHttpMcpHandler, type HttpMcpController } from "@myriosx/toolkit/mcp";
import { startMockGateway } from "./mock-gateway.js";

const gatewayPort = Number(process.env.GATEWAY_PORT ?? "8787");
const mcpPort = Number(process.env.MCP_PORT ?? "3000");

const notifyToolsRef: { current?: (subject: string) => Promise<void> } = {};

const gateway = await startMockGateway({
  hostname: "127.0.0.1",
  port: gatewayPort,
  async onToolsChanged(subject) {
    await notifyToolsRef.current?.(subject);
  },
});

const resourceUrl = `http://127.0.0.1:${mcpPort}/mcp`;
const remoteCatalog = createHttpCatalog({
  baseUrl: gateway.baseUrl,
  cache: createLruCacheStore(512),
  ttlMs: 30_000,
});
const remoteRuntime = createRuntime({ catalog: remoteCatalog });

const mcpController: HttpMcpController = createHttpMcpHandler({
  name: "acme-remote-mcp",
  version: "0.1.0",
  runtime: remoteRuntime,
  stateful: true,
  enableJsonResponse: true,
  mode: "adaptive",
  adaptiveThreshold: 25,
  oauth: {
    resource: resourceUrl,
    authorizationServers: [gateway.baseUrl],
    scopesSupported: ["tools.read", "tools.write"],
    verifyBearer: createJwksBearerVerifier({
      jwksUri: `${gateway.baseUrl}/.well-known/jwks.json`,
      issuer: gateway.baseUrl,
      expectedResource: resourceUrl,
    }),
  },
});
notifyToolsRef.current = async (subject) => {
  await mcpController.notifyToolsChanged({ subject, token: "" });
};

const mcpServer = Bun.serve({
  hostname: "127.0.0.1",
  port: mcpPort,
  fetch: (req) => mcpController.fetch(req),
});

console.log(`
================================================================
ai-kit 本地全栈演示服务已启动
================================================================
OAuth 2.1 + 动态网关 : ${gateway.baseUrl}
Remote HTTP MCP      : http://127.0.0.1:${mcpServer.port}/mcp
RFC 9728 Metadata    : http://127.0.0.1:${mcpServer.port}/.well-known/oauth-protected-resource

在另一个终端直接体验 CLI（任意命令可加 --json 查看结构化输出）:

  # 1. 直接登录（默认浏览器 OAuth 2.1 PKCE，自动打开登录页，可选 Alice 管理员或 Bob 只读）
  bun run cli auth login

  # 2. 查看当前登录身份与支持的 Tool 列表
  bun run cli auth status
  bun run cli tools
  bun run cli describe docs.get

  # 3. 获取业务内容
  bun run cli docs list
  bun run cli docs get --id doc-001
  bun run cli orders list --status paid

  # 4. 体验写操作干跑 & 确认（Alice 账号可用）
  bun run cli orders refund --id ord-1001 --reason "测试退款" --dry-run
  bun run cli orders refund --id ord-1001 --reason "测试退款" --yes

  # 5. 动态给 Alice 开启新工具 reports.summary，并立即刷新验证
  curl -s -X POST ${gateway.baseUrl}/admin/tools/enable \\
    -H 'content-type: application/json' -d '{"subject":"alice","tool":"reports.summary"}'
  bun run cli tools --refresh
  bun run cli reports summary

  # 6. 输出本地 MCP 客户端配置
  bun run cli mcp config

  # 7. 退出登录并撤销服务端 Token
  bun run cli auth logout
================================================================
按 Ctrl+C 停止服务
`);

const shutdown = async () => {
  await mcpController.close();
  await mcpServer.stop(true);
  await gateway.stop();
  process.exit(0);
};
process.once("SIGINT", () => void shutdown());
process.once("SIGTERM", () => void shutdown());
