#!/usr/bin/env bun
/**
 * One-command end-to-end walkthrough proving the complete ai-kit lifecycle:
 * 1. Unauthenticated guard vs offline local tool
 * 2. Plain `auth login` (default OAuth 2.1 PKCE S256) + session persistence + `auth status`
 * 3. Fetching the dynamic account-scoped tool list (`tools`, `describe`)
 * 4. Fetching real business content (`docs list`, declarative REST `docs get`, `orders list`)
 * 5. WritePolicy enforcement (confirmation exit code 10, `--dry-run`, `--yes`, `--idempotency-key`)
 * 6. Automatic 401 refresh after access token expiry
 * 7. Runtime backend tool toggle -> immediate refresh & invocation of newly enabled tool
 * 8. Multi-tenant Remote Streamable HTTP MCP (RFC 9728 401, ES256 JWKS verification, Alice vs Bob isolation)
 * 9. OAuth 2.1 logout with RFC 7009 token revocation
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CliIo } from "@myriosx/toolkit/cli";
import { createJwksBearerVerifier } from "@myriosx/toolkit/core/auth-bearer";
import { createHttpCatalog } from "@myriosx/toolkit/core/catalog";
import { createRuntime } from "@myriosx/toolkit/core/runtime";
import { createLruCacheStore } from "@myriosx/toolkit/core/store";
import { createHttpMcpHandler } from "@myriosx/toolkit/mcp";
import { createDemoCli } from "./cli.js";
import { startMockGateway } from "./mock-gateway.js";

interface RunCliResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  json: Record<string, unknown>;
}

function createBufferedIo(): CliIo & { getStdout(): string; getStderr(): string } {
  let out = "";
  let err = "";
  return {
    getStdout: () => out,
    getStderr: () => err,
    stdout: {
      isTTY: false,
      write(chunk: string) {
        out += chunk;
      },
    },
    stderr: {
      isTTY: false,
      write(chunk: string) {
        err += chunk;
      },
    },
  };
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(`Demo assertion failed: ${message}`);
  }
}

export async function runFullE2eDemo(options?: { silent?: boolean }): Promise<void> {
  const log = (title: string, detail?: unknown) => {
    if (options?.silent) return;
    console.log(`\n▶ ${title}`);
    if (detail !== undefined) {
      console.log(typeof detail === "string" ? detail : JSON.stringify(detail, null, 2));
    }
  };

  const stateDir = mkdtempSync(join(tmpdir(), "ai-kit-full-e2e-"));
  const gateway = await startMockGateway({
    hostname: "127.0.0.1",
    port: 0,
    autoApproveDeviceAs: "alice",
  });

  // Also wire up a multi-tenant Remote Streamable HTTP MCP server backed by the SAME gateway
  const remoteCatalog = createHttpCatalog({
    baseUrl: gateway.baseUrl,
    cache: createLruCacheStore(128),
    ttlMs: 60_000,
  });
  const remoteRuntime = createRuntime({ catalog: remoteCatalog });
  const mcpResource = "https://mcp.acme.local/mcp";
  const remoteMcp = createHttpMcpHandler({
    name: "acme-remote-mcp",
    version: "0.1.0",
    runtime: remoteRuntime,
    mode: "adaptive",
    adaptiveThreshold: 25,
    oauth: {
      resource: mcpResource,
      authorizationServers: [gateway.baseUrl],
      scopesSupported: ["tools.read", "tools.write"],
      verifyBearer: createJwksBearerVerifier({
        jwksUri: `${gateway.baseUrl}/.well-known/jwks.json`,
        issuer: gateway.baseUrl,
        expectedResource: mcpResource,
      }),
    },
  });

  const { cli } = createDemoCli({
    gatewayUrl: gateway.baseUrl,
    stateDir,
    deviceInitialPollDelayMs: 0,
    // Simulate browser user approving login as Alice when running plain `auth login`
    openBrowser(authorizeUrl) {
      void (async () => {
        const parsed = new URL(authorizeUrl);
        const approveForm = new URLSearchParams({
          redirect_uri: parsed.searchParams.get("redirect_uri") ?? "",
          state: parsed.searchParams.get("state") ?? "",
          code_challenge: parsed.searchParams.get("code_challenge") ?? "",
          client_id: parsed.searchParams.get("client_id") ?? "",
          scope: parsed.searchParams.get("scope") ?? "",
          resource: parsed.searchParams.get("resource") ?? "",
          account: "alice",
        });
        const approveRes = await fetch(`${gateway.baseUrl}/oauth/authorize/approve`, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: approveForm.toString(),
          redirect: "manual",
        });
        const callbackUrl = approveRes.headers.get("location");
        if (callbackUrl) await fetch(callbackUrl);
      })();
    },
  });

  async function execCli(argv: string[]): Promise<RunCliResult> {
    const io = createBufferedIo();
    const exitCode = await cli.execute([...argv, "--json"], io);
    const raw = exitCode === 0 ? io.getStdout() : io.getStderr();
    return {
      exitCode,
      stdout: io.getStdout(),
      stderr: io.getStderr(),
      json: JSON.parse(raw) as Record<string, unknown>,
    };
  }

  try {
    // Step 1: Unauthenticated state
    const unauthTools = await execCli(["tools"]);
    assert(unauthTools.exitCode === 3, `Expected exit 3 before login, got ${unauthTools.exitCode}`);
    const offlineDiag = await execCli(["local", "env-check"]);
    assert(offlineDiag.exitCode === 0, "Expected offline local tool to succeed before login");
    log("Step 1: 未登录状态验证（远程受保护返回退出码 3；本地离线工具可用）", {
      remoteToolsExitCode: unauthTools.exitCode,
      offlineTool: offlineDiag.json.data,
    });

    // Step 2: Plain `auth login` (defaults directly to OAuth 2.1 PKCE S256, no --flow needed)
    const loginRes = await execCli(["auth", "login"]);
    assert(loginRes.exitCode === 0, `Login failed: ${loginRes.stderr}`);
    const statusRes = await execCli(["auth", "status"]);
    assert(statusRes.exitCode === 0, "auth status failed");
    const statusData = statusRes.json.data as {
      authenticated: boolean;
      subject: string;
      email: string;
      grantFlow: string;
    };
    assert(
      statusData.authenticated &&
        statusData.subject === "alice" &&
        statusData.grantFlow === "authorization_code",
      "Expected logged in as alice via default authorization_code flow",
    );
    log("Step 2: 直接 `auth login` 完成 OAuth 2.1 PKCE 登录并持久化会话", statusData);

    // Step 3: List supported tools & describe schema
    const toolsRes = await execCli(["tools"]);
    assert(toolsRes.exitCode === 0, `tools failed: ${toolsRes.stderr}`);
    const toolList = toolsRes.json.data as Array<{ name: string; mode: string; source: string }>;
    const toolNames = toolList.map((t) => t.name);
    assert(
      toolNames.includes("docs.list") &&
        toolNames.includes("docs.get") &&
        toolNames.includes("orders.list") &&
        toolNames.includes("local.env-check"),
      `Unexpected tools: ${toolNames.join(", ")}`,
    );
    const descRes = await execCli(["describe", "docs.get"]);
    assert(descRes.exitCode === 0, "describe docs.get failed");
    log("Step 3: 获取当前账号支持的 Tool 列表", {
      count: toolList.length,
      tools: toolList.map((t) => `${t.name} [${t.mode}/${t.source}]`),
    });

    // Step 4: Fetch real business content (unified RPC + declarative REST)
    const docsListRes = await execCli(["docs", "list"]);
    assert(docsListRes.exitCode === 0, `docs list failed: ${docsListRes.stderr}`);
    const docsItems = docsListRes.json.data as Array<{ id: string; title: string }>;
    assert(docsItems.length === 3, `Expected 3 docs, got ${docsItems.length}`);

    const docDetailRes = await execCli(["docs", "get", "--id", "doc-001"]);
    assert(docDetailRes.exitCode === 0, `docs get failed: ${docDetailRes.stderr}`);
    const docDetail = docDetailRes.json.data as { id: string; title: string; content: string };
    assert(
      docDetail.id === "doc-001" && docDetail.content.includes("ai-kit"),
      "Unexpected doc detail",
    );

    const ordersListRes = await execCli(["orders", "list", "--status", "paid"]);
    assert(ordersListRes.exitCode === 0, `orders list failed: ${ordersListRes.stderr}`);
    const paidOrders = ordersListRes.json.data as Array<{ id: string; status: string }>;
    assert(paidOrders.length === 2, `Expected 2 paid orders, got ${paidOrders.length}`);
    const pages = await execCli(["orders", "list", "--status", "paid", "--limit", "1", "--all"]);
    assert(
      pages.exitCode === 0 && JSON.stringify(pages.json.data) === JSON.stringify(paidOrders),
      "Paging changed filtered results",
    );
    log("Step 4: 获取业务内容（文章列表 + REST 文档详情 + 已支付订单）", {
      docs: docsItems.map((d) => `${d.id}: ${d.title}`),
      docDetailTitle: docDetail.title,
      docDetailSnippet: `${docDetail.content.slice(0, 48)}...`,
      paidOrderIds: paidOrders.map((o) => o.id),
    });

    // Step 5: WritePolicy controls (confirmation, dry-run, idempotency)
    const refundBlocked = await execCli([
      "orders",
      "refund",
      "--id",
      "ord-1001",
      "--reason",
      "test",
    ]);
    assert(
      refundBlocked.exitCode === 10,
      `Expected exit 10 confirmation, got ${refundBlocked.exitCode}`,
    );

    const refundDry = await execCli([
      "orders",
      "refund",
      "--id",
      "ord-1001",
      "--reason",
      "duplicate charge",
      "--dry-run",
    ]);
    assert(refundDry.exitCode === 0, `refund --dry-run failed: ${refundDry.stderr}`);

    const createOrderRes = await execCli([
      "orders",
      "create",
      "--customer",
      "Gamma Tech",
      "--item",
      "AI-Kit Support",
      "--amount",
      "500",
      "--idempotency-key",
      "idem-demo-001",
    ]);
    assert(createOrderRes.exitCode === 0, `orders create failed: ${createOrderRes.stderr}`);
    log("Step 5: 写操作安全治理（未确认拦截=10 / 干跑预览 / 幂等创建订单）", {
      blockedExitCode: refundBlocked.exitCode,
      dryRunPreview: refundDry.json.data,
      createdOrder: createOrderRes.json.data,
    });

    // Step 6: Simulate expired access token -> transparent 401 refresh
    gateway.expireAccessTokensFor("alice");
    const afterRefreshRes = await execCli(["docs", "list", "--tag", "oauth"]);
    assert(
      afterRefreshRes.exitCode === 0,
      `Expected auto-refresh on 401, got: ${afterRefreshRes.stderr}`,
    );
    const oauthDocs = afterRefreshRes.json.data as Array<{ id: string; title: string }>;
    assert(oauthDocs.length === 1 && oauthDocs[0]!.id === "doc-002", "Expected filtered doc-002");
    log("Step 6: 模拟 Access Token 过期 -> CLI 遇到 401 自动无感刷新并取回内容", oauthDocs);

    // Step 7: Admin dynamically adds `reports.summary` for Alice at runtime
    await gateway.enableToolFor("alice", "reports.summary");
    await remoteMcp.notifyToolsChanged({ subject: "alice", token: "" });

    const refreshedToolsRes = await execCli(["tools", "--refresh"]);
    assert(refreshedToolsRes.exitCode === 0, "tools --refresh failed");
    const refreshedNames = (refreshedToolsRes.json.data as Array<{ name: string }>).map(
      (t) => t.name,
    );
    assert(
      refreshedNames.includes("reports.summary"),
      "Expected dynamically enabled reports.summary",
    );

    const reportRes = await execCli(["reports", "summary"]);
    assert(reportRes.exitCode === 0, `reports summary failed: ${reportRes.stderr}`);
    log(
      "Step 7: 后台热更新工具列表 -> 立即调用新下发的 `reports.summary` 获取实时报表",
      reportRes.json.data,
    );

    // Step 8: Multi-tenant Remote Streamable HTTP MCP (ES256 JWKS + per-account tool isolation)
    const mcpHeaders = (token?: string) => ({
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    });
    const unauthMcp = await remoteMcp.fetch(
      new Request("http://127.0.0.1/mcp", {
        method: "POST",
        headers: mcpHeaders(),
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      }),
    );
    assert(unauthMcp.status === 401, `Expected 401 on unauth MCP, got ${unauthMcp.status}`);

    const aliceTokens = await gateway.issueTokenFor("alice", { resource: mcpResource });
    const bobTokens = await gateway.issueTokenFor("bob", { resource: mcpResource });

    const aliceMcpList = (await (
      await remoteMcp.fetch(
        new Request("http://127.0.0.1/mcp", {
          method: "POST",
          headers: mcpHeaders(aliceTokens.accessToken),
          body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
        }),
      )
    ).json()) as { result: { tools: Array<{ name: string }> } };

    const bobMcpList = (await (
      await remoteMcp.fetch(
        new Request("http://127.0.0.1/mcp", {
          method: "POST",
          headers: mcpHeaders(bobTokens.accessToken),
          body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list", params: {} }),
        }),
      )
    ).json()) as { result: { tools: Array<{ name: string }> } };

    const bobMcpCall = (await (
      await remoteMcp.fetch(
        new Request("http://127.0.0.1/mcp", {
          method: "POST",
          headers: mcpHeaders(bobTokens.accessToken),
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 4,
            method: "tools/call",
            params: { name: "docs_get", arguments: { id: "doc-003" } },
          }),
        }),
      )
    ).json()) as { result: { isError?: boolean; structuredContent: { data: DemoDocSummary } } };

    const aliceToolNames = aliceMcpList.result.tools.map((t) => t.name);
    const bobToolNames = bobMcpList.result.tools.map((t) => t.name);
    assert(
      aliceToolNames.includes("reports_summary") && aliceToolNames.includes("orders_refund"),
      "Alice MCP tools mismatch",
    );
    assert(
      !bobToolNames.includes("orders_refund") && bobToolNames.includes("docs_get"),
      "Bob MCP isolation failed",
    );
    assert(
      !bobMcpCall.result.isError && bobMcpCall.result.structuredContent.data.id === "doc-003",
      "Bob MCP docs_get failed",
    );
    log("Step 8: Remote HTTP MCP（ES256 JWKS 验签 + 多租户按账号隔离工具列表与内容获取）", {
      unauthStatus: unauthMcp.status,
      wwwAuthenticate: unauthMcp.headers.get("www-authenticate"),
      aliceTools: aliceToolNames,
      bobTools: bobToolNames,
      bobFetchedDoc: bobMcpCall.result.structuredContent.data.title,
    });

    // Step 9: OAuth 2.1 Logout + RFC 7009 Revocation
    const logoutRes = await execCli(["auth", "logout"]);
    assert(logoutRes.exitCode === 0, "logout failed");
    const logoutData = logoutRes.json.data as { cleared: boolean; revoked: boolean };
    assert(logoutData.cleared && logoutData.revoked, "Expected cleared & revoked true");
    log("Step 9: OAuth 2.1 登出并撤销服务端 Token（RFC 7009）", logoutData);
  } finally {
    await remoteMcp.close();
    await gateway.stop();
    rmSync(stateDir, { recursive: true, force: true });
  }
}

interface DemoDocSummary {
  id: string;
  title: string;
}

if (import.meta.main) {
  await runFullE2eDemo();
  console.log("\n✅ 全部端到端流程验证通过！");
}
