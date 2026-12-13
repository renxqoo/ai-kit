/**
 * Self-contained local OAuth 2.1 Authorization Server + Dynamic Tool Gateway (`Bun.serve`).
 *
 * Implements the full contract in `docs/gateway-contract.md`:
 * - RFC 8414 Discovery (`/.well-known/oauth-authorization-server`)
 * - ES256 (P-256) JWT signing & JWKS (`/.well-known/jwks.json`)
 * - OAuth 2.1 Authorization Code + PKCE S256 (interactive HTML login page)
 * - RFC 8628 Device Authorization Grant (interactive approval or optional auto-approve for scripts)
 * - Client Credentials + Refresh Token rotation
 * - RFC 7662 Token Introspection & RFC 7009 Token Revocation
 * - Dynamic per-account tool catalog (`GET /v1/tools` with ETag / 304)
 * - Unified RPC (`POST /v1/tools/:name/invoke`) + Declarative REST (`GET /api/docs/:id`)
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { AiKitError, ApiError, ValidationError } from "@myriosx/toolkit/core/errors";
import { runIdempotent } from "@myriosx/toolkit/core/runtime";
import { createMemoryStore } from "@myriosx/toolkit/core/store";
import { isPlainRecord, validateToolInput, type ToolDescriptor } from "@myriosx/toolkit/core/tool";

export interface DemoAccount {
  subject: string;
  name: string;
  email: string;
  role: "admin" | "viewer";
}

export interface DemoDoc {
  id: string;
  title: string;
  author: string;
  tags: string[];
  summary: string;
  content: string;
  updatedAt: string;
}

export interface DemoOrder {
  id: string;
  customer: string;
  item: string;
  amount: number;
  status: "paid" | "pending" | "refunded";
}

export interface StartMockGatewayOptions {
  hostname?: string;
  port?: number;
  /** Automatically approve device-code requests as this account (useful for automated scripts/tests). */
  autoApproveDeviceAs?: "alice" | "bob";
  /** Optional callback triggered whenever admin updates an account's enabled tool list. */
  onToolsChanged?: (subject: string) => Promise<void> | void;
}

export interface MockGatewayHandle {
  readonly baseUrl: string;
  readonly port: number;
  readonly accounts: Readonly<Record<string, DemoAccount>>;
  /** Mint a real signed ES256 JWT for testing multi-tenant clients (e.g. Remote MCP). */
  issueTokenFor(
    subject: "alice" | "bob",
    opts?: { resource?: string; scope?: string; expiresInSec?: number },
  ): Promise<{ accessToken: string; refreshToken: string }>;
  /** Force-expire all current access tokens for `subject` to test automatic 401 refresh. */
  expireAccessTokensFor(subject: string): void;
  /** Dynamically add or remove a tool for an account at runtime (bumps catalog version & ETag). */
  setAccountTools(subject: string, toolNames: readonly string[]): Promise<void>;
  enableToolFor(subject: string, toolName: string): Promise<void>;
  stop(): Promise<void>;
}

interface ActiveAccessToken {
  subject: string;
  scope: string;
  resource?: string;
  expiresAtMs: number;
  revoked: boolean;
}

interface ActiveRefreshToken {
  subject: string;
  scope: string;
  resource?: string;
  revoked: boolean;
}

interface PendingAuthCode {
  code: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  subject: string;
  scope: string;
  resource?: string;
  expiresAtMs: number;
}

interface PendingDeviceCode {
  deviceCode: string;
  userCode: string;
  scope: string;
  resource?: string;
  approvedSubject?: string;
  denied?: boolean;
  expiresAtMs: number;
}

const ACCOUNTS: Record<"alice" | "bob", DemoAccount> = {
  alice: {
    subject: "alice",
    name: "Alice Chen",
    email: "alice@acme.local",
    role: "admin",
  },
  bob: {
    subject: "bob",
    name: "Bob Lin",
    email: "bob@acme.local",
    role: "viewer",
  },
};

function buildAllToolDescriptors(): Record<string, ToolDescriptor> {
  return {
    "docs.list": {
      name: "docs.list",
      group: "docs",
      description: "列出当前账号可访问的内部文档列表",
      inputSchema: {
        type: "object",
        properties: {
          tag: { type: "string", description: "按标签过滤，例如 architecture / onboarding" },
        },
        additionalProperties: false,
      },
      policy: { mode: "read" },
      source: "remote",
      examples: [{ tag: "architecture" }],
    },
    "docs.get": {
      name: "docs.get",
      group: "docs",
      description: "获取单篇文档的完整正文内容（演示声明式 REST 绑定 GET /api/docs/{id}）",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "string", minLength: 1, description: "文档 ID，如 doc-001" },
        },
        required: ["id"],
        additionalProperties: false,
      },
      policy: { mode: "read" },
      source: "remote",
      http: { method: "GET", path: "/api/docs/{id}" },
      examples: [{ id: "doc-001" }],
    },
    "orders.list": {
      name: "orders.list",
      group: "orders",
      description: "查询业务订单列表，支持按状态筛选",
      inputSchema: {
        type: "object",
        properties: {
          status: { type: "string", enum: ["paid", "pending", "refunded"] },
          limit: { type: "integer", minimum: 1, maximum: 50 },
          nextToken: {
            type: "string",
            minLength: 1,
            description: "上一页的 meta.pagination.nextToken",
          },
        },
        additionalProperties: false,
      },
      policy: { mode: "read" },
      source: "remote",
      examples: [{ status: "paid", limit: 10 }],
    },
    "orders.create": {
      name: "orders.create",
      group: "orders",
      description: "创建新业务订单（支持干跑预览 + 幂等键防重）",
      inputSchema: {
        type: "object",
        properties: {
          customer: { type: "string", minLength: 1 },
          item: { type: "string", minLength: 1 },
          amount: { type: "number", minimum: 1 },
        },
        required: ["customer", "item", "amount"],
        additionalProperties: false,
      },
      policy: {
        mode: "write",
        confirmation: "none",
        dryRun: true,
        idempotency: "required",
      },
      source: "remote",
    },
    "orders.refund": {
      name: "orders.refund",
      group: "orders",
      description: "对指定订单发起退款（高风险写操作：需显式确认，支持干跑）",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "string", minLength: 1, description: "订单 ID，如 ord-1001" },
          reason: { type: "string", minLength: 1, description: "退款原因" },
        },
        required: ["id", "reason"],
        additionalProperties: false,
      },
      policy: {
        mode: "write",
        confirmation: "required",
        dryRun: true,
        idempotency: "optional",
      },
      source: "remote",
    },
    "reports.summary": {
      name: "reports.summary",
      group: "reports",
      description: "动态下发的实时运营汇总报表（演示登录后后台热更新工具列表）",
      inputSchema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      policy: { mode: "read" },
      source: "remote",
    },
  };
}

export async function startMockGateway(
  options: StartMockGatewayOptions = {},
): Promise<MockGatewayHandle> {
  const hostname = options.hostname ?? "127.0.0.1";
  const requestedPort = options.port ?? 0;

  // Generate real ES256 (P-256) keypair for standard JWKS / JWT signing & verification
  const keyPair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const publicJwk = (await crypto.subtle.exportKey("jwk", keyPair.publicKey)) as Record<
    string,
    unknown
  >;
  publicJwk.kid = "demo-ec-1";
  publicJwk.use = "sig";
  publicJwk.alg = "ES256";

  const toolRegistry = buildAllToolDescriptors();
  const accountTools = new Map<string, string[]>([
    ["alice", ["docs.list", "docs.get", "orders.list", "orders.create", "orders.refund"]],
    ["bob", ["docs.list", "docs.get", "orders.list"]],
  ]);
  const accountVersions = new Map<string, number>([
    ["alice", 1],
    ["bob", 1],
  ]);

  const docs: DemoDoc[] = [
    {
      id: "doc-001",
      title: "ai-kit 统一架构指南",
      author: "Alice Chen",
      tags: ["architecture", "sdk"],
      summary: "一次定义 Tool，同时暴露 CLI、Local Stdio MCP 与 Remote HTTP MCP。",
      content:
        "ai-kit 采用严格 4 层单向依赖：L1 Errors/Store -> L2 Http/Tool -> L3 Auth/Catalog/Runtime -> L4 CLI/MCP。所有业务工具通过网关 GET /v1/tools 按账号动态下发。",
      updatedAt: "2026-12-12T10:00:00Z",
    },
    {
      id: "doc-002",
      title: "OAuth 2.1 接入与令牌生命周期",
      author: "Alice Chen",
      tags: ["security", "oauth"],
      summary: "支持 RFC 8414 发现、PKCE S256、Device Grant、RFC 8707 aud 绑定与 JWKS 本地验签。",
      content:
        "CLI 与本地 MCP 使用 FileStore + SQLite 跨进程锁保护 refresh_token 轮换；多租户 Remote MCP 完全无状态，按请求验证 Bearer JWT 并隔离租户上下文。",
      updatedAt: "2026-12-12T14:30:00Z",
    },
    {
      id: "doc-003",
      title: "新成员快速上手手册",
      author: "Bob Lin",
      tags: ["onboarding"],
      summary: "五分钟完成本地登录、拉取工具列表与执行第一次查询。",
      content:
        "运行 `auth login` 完成登录，运行 `tools` 查看当前账号可用命令，使用 `describe <tool>` 查看参数 schema，再直接调用对应业务命令。",
      updatedAt: "2026-12-13T01:00:00Z",
    },
  ];

  const orders: DemoOrder[] = [
    {
      id: "ord-1001",
      customer: "Acme Corp",
      item: "Enterprise Seat x10",
      amount: 2990,
      status: "paid",
    },
    {
      id: "ord-1002",
      customer: "Nova Labs",
      item: "Gateway Pro Plan",
      amount: 990,
      status: "paid",
    },
    {
      id: "ord-1003",
      customer: "Pixel Studio",
      item: "Starter Pack",
      amount: 199,
      status: "pending",
    },
  ];
  const receipts = createMemoryStore();

  const activeTokens = new Map<string, ActiveAccessToken>();
  const refreshTokens = new Map<string, ActiveRefreshToken>();
  const authCodes = new Map<string, PendingAuthCode>();
  const deviceCodes = new Map<string, PendingDeviceCode>();

  let baseUrl = "";

  async function signJwt(
    subject: string,
    opts: { scope: string; resource?: string; expiresInSec: number },
  ): Promise<string> {
    const account = ACCOUNTS[subject as "alice" | "bob"] ?? ACCOUNTS.alice;
    const nowSec = Math.floor(Date.now() / 1000);
    const header = { alg: "ES256", typ: "JWT", kid: "demo-ec-1" };
    const payload: Record<string, unknown> = {
      iss: baseUrl,
      sub: account.subject,
      name: account.name,
      email: account.email,
      scope: opts.scope,
      iat: nowSec,
      exp: nowSec + opts.expiresInSec,
      jti: randomUUID(),
      ...(opts.resource ? { aud: opts.resource } : {}),
    };
    const h = Buffer.from(JSON.stringify(header)).toString("base64url");
    const p = Buffer.from(JSON.stringify(payload)).toString("base64url");
    const sig = new Uint8Array(
      await crypto.subtle.sign(
        { name: "ECDSA", hash: "SHA-256" },
        keyPair.privateKey,
        new TextEncoder().encode(`${h}.${p}`),
      ),
    );
    return `${h}.${p}.${Buffer.from(sig).toString("base64url")}`;
  }

  async function mintSessionTokens(
    subject: string,
    opts?: { scope?: string; resource?: string; expiresInSec?: number },
  ): Promise<{ accessToken: string; refreshToken: string; expiresIn: number; scope: string }> {
    const scope = opts?.scope || "tools.read tools.write offline_access";
    const expiresIn = opts?.expiresInSec ?? 3600;
    const accessToken = await signJwt(subject, {
      scope,
      resource: opts?.resource,
      expiresInSec: expiresIn,
    });
    const refreshToken = `rt_${randomBytes(18).toString("base64url")}`;
    activeTokens.set(accessToken, {
      subject,
      scope,
      resource: opts?.resource,
      expiresAtMs: Date.now() + expiresIn * 1000,
      revoked: false,
    });
    refreshTokens.set(refreshToken, {
      subject,
      scope,
      resource: opts?.resource,
      revoked: false,
    });
    return { accessToken, refreshToken, expiresIn, scope };
  }

  function authenticateBearer(request: Request): ActiveAccessToken | null {
    const header = request.headers.get("authorization");
    if (!header) return null;
    const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
    if (!match?.[1]) return null;
    const record = activeTokens.get(match[1]);
    if (!record || record.revoked || Date.now() >= record.expiresAtMs) return null;
    return record;
  }

  async function setAccountTools(subject: string, toolNames: readonly string[]) {
    const names = [...new Set(toolNames)].filter((name) => Object.hasOwn(toolRegistry, name));
    const current = accountTools.get(subject) ?? [];
    if (names.length === current.length && names.every((name, i) => name === current[i])) return;
    accountTools.set(subject, names);
    accountVersions.set(subject, (accountVersions.get(subject) ?? 1) + 1);
    await options.onToolsChanged?.(subject);
  }

  function enableToolFor(subject: string, toolName: string) {
    return setAccountTools(subject, [...(accountTools.get(subject) ?? []), toolName]);
  }

  function getCatalogFor(subject: string): {
    version: string;
    etag: string;
    tools: ToolDescriptor[];
  } {
    const verNum = accountVersions.get(subject) ?? 1;
    const names = accountTools.get(subject) ?? [];
    const tools = names.map((name) => toolRegistry[name]!);
    const version = `2026-12-13.${subject}.v${verNum}`;
    const etag = `"${createHash("sha256").update(JSON.stringify({ version, names })).digest("hex").slice(0, 16)}"`;
    return { version, etag, tools };
  }

  async function handleToolInvoke(
    subject: string,
    toolName: string,
    body: unknown,
    previewHeader: string | null,
    idempotencyKey: string | null,
  ): Promise<Response> {
    const allowed = accountTools.get(subject) ?? [];
    if (!allowed.includes(toolName)) {
      return Response.json(
        {
          subtype: "tool_disabled",
          message: `Tool "${toolName}" is not enabled for account "${subject}"`,
        },
        { status: 403 },
      );
    }

    // A misspelled preview control must never be interpreted as a real write.
    if (
      !isPlainRecord(body) ||
      Object.keys(body).some((key) => key !== "input" && key !== "dryRun") ||
      (body.dryRun !== undefined && typeof body.dryRun !== "boolean")
    ) {
      throw new ValidationError({
        subtype: "invalid_argument",
        message: "Invalid invocation body",
      });
    }
    const preview = previewHeader?.toLowerCase();
    if (preview !== undefined && preview !== "true" && preview !== "false") {
      throw new ValidationError({
        subtype: "invalid_argument",
        message: "X-Dry-Run must be true or false",
      });
    }
    const descriptor = toolRegistry[toolName]!;
    const input = await validateToolInput(descriptor.inputSchema, body.input);
    const dryRun = preview === "true" || body.dryRun === true;

    if (toolName === "docs.list") {
      const tag = typeof input.tag === "string" ? input.tag.trim().toLowerCase() : "";
      const filtered = tag ? docs.filter((d) => d.tags.includes(tag)) : docs;
      return Response.json({
        data: filtered.map((d) => ({
          id: d.id,
          title: d.title,
          author: d.author,
          tags: d.tags,
          summary: d.summary,
        })),
        meta: { count: filtered.length, pagination: { complete: true } },
      });
    }

    if (toolName === "orders.list") {
      const status = typeof input.status === "string" ? input.status : undefined;
      const limit = typeof input.limit === "number" ? input.limit : 50;
      const filtered = status ? orders.filter((o) => o.status === status) : orders;
      const start =
        input.nextToken === undefined
          ? 0
          : filtered.findIndex((order) => order.id === input.nextToken) + 1;
      if (input.nextToken !== undefined && !start) {
        return Response.json(
          { subtype: "invalid_page", message: "Invalid order cursor" },
          { status: 400 },
        );
      }
      const page = filtered.slice(start, start + limit);
      const complete = start + page.length === filtered.length;
      return Response.json({
        data: page,
        meta: {
          count: page.length,
          pagination: {
            total: filtered.length,
            complete,
            ...(!complete ? { nextToken: page.at(-1)!.id } : {}),
          },
        },
      });
    }

    async function writeOrder(fields: unknown[], operation: () => Record<string, unknown>) {
      if (dryRun) return Response.json({ data: operation(), meta: { dryRun: true } });
      if (!idempotencyKey) {
        if (descriptor.policy.mode === "write" && descriptor.policy.idempotency === "required") {
          throw new ValidationError({
            subtype: "missing_idempotency_key",
            message: "Idempotency-Key is required",
          });
        }
        return Response.json({ data: operation() });
      }
      // One slot per key keeps the original process-lifetime replay guarantee.
      const { data, replayed } = await runIdempotent(
        {
          store: receipts,
          scope: [subject, toolName, idempotencyKey],
          key: idempotencyKey,
          fingerprint: JSON.stringify(fields),
          capacity: 1,
        },
        operation,
      );
      return Response.json({ data, ...(replayed ? { meta: { idempotentReplay: true } } : {}) });
    }

    if (toolName === "orders.create") {
      const customer = String(input.customer);
      const item = String(input.item);
      const amount = Number(input.amount);
      return writeOrder([customer, item, amount], () => {
        if (dryRun)
          return { preview: { action: "create_order", customer, item, amount, operator: subject } };
        const created: DemoOrder = {
          id: `ord-${1001 + orders.length}`,
          customer,
          item,
          amount,
          status: "paid",
        };
        orders.push(created);
        return { ...created };
      });
    }

    if (toolName === "orders.refund") {
      const { id, reason } = input;
      return writeOrder([id, reason], () => {
        const target = orders.find((order) => order.id === id);
        if (!target) {
          throw new ApiError({
            code: 404,
            subtype: "not_found",
            message: `Order "${id}" not found`,
          });
        }
        if (target.status !== "paid") {
          throw new ValidationError({
            code: 422,
            subtype: "order_not_paid",
            message: "Only paid orders can be refunded",
          });
        }
        if (dryRun) {
          return {
            preview: {
              action: "refund_order",
              orderId: id,
              amount: target.amount,
              currentStatus: target.status,
              reason,
            },
          };
        }
        target.status = "refunded";
        return { refunded: true, order: { ...target }, reason, operator: subject };
      });
    }

    if (toolName === "reports.summary") {
      const paidOrders = orders.filter((o) => o.status === "paid");
      const refundedOrders = orders.filter((o) => o.status === "refunded");
      return Response.json({
        data: {
          generatedBy: subject,
          totalDocs: docs.length,
          totalOrders: orders.length,
          paidCount: paidOrders.length,
          refundedCount: refundedOrders.length,
          paidRevenue: paidOrders.reduce((sum, o) => sum + o.amount, 0),
        },
      });
    }

    return Response.json({ message: `Unknown tool "${toolName}"` }, { status: 404 });
  }

  const server = Bun.serve({
    hostname,
    port: requestedPort,
    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url);
      const { pathname } = url;

      // 1. RFC 8414 OAuth 2.1 Authorization Server Metadata
      if (
        request.method === "GET" &&
        (pathname === "/.well-known/oauth-authorization-server" ||
          pathname === "/.well-known/openid-configuration")
      ) {
        return Response.json({
          issuer: baseUrl,
          authorization_endpoint: `${baseUrl}/oauth/authorize`,
          token_endpoint: `${baseUrl}/oauth/token`,
          device_authorization_endpoint: `${baseUrl}/oauth/device`,
          revocation_endpoint: `${baseUrl}/oauth/revoke`,
          introspection_endpoint: `${baseUrl}/oauth/introspect`,
          userinfo_endpoint: `${baseUrl}/oauth/userinfo`,
          jwks_uri: `${baseUrl}/.well-known/jwks.json`,
          response_types_supported: ["code"],
          grant_types_supported: [
            "authorization_code",
            "urn:ietf:params:oauth:grant-type:device_code",
            "client_credentials",
            "refresh_token",
          ],
          code_challenge_methods_supported: ["S256"],
          scopes_supported: ["tools.read", "tools.write", "offline_access"],
        });
      }

      // 2. JWKS endpoint for stateless ES256 verification
      if (request.method === "GET" && pathname === "/.well-known/jwks.json") {
        return Response.json({ keys: [publicJwk] });
      }

      // 3. Interactive OAuth 2.1 Authorization Code + PKCE S256 login page
      if (request.method === "GET" && pathname === "/oauth/authorize") {
        const redirectUri = url.searchParams.get("redirect_uri") ?? "";
        const state = url.searchParams.get("state") ?? "";
        const codeChallenge = url.searchParams.get("code_challenge") ?? "";
        const clientId = url.searchParams.get("client_id") ?? "demo-client";
        const scope = url.searchParams.get("scope") ?? "tools.read tools.write offline_access";
        const resource = url.searchParams.get("resource") ?? "";

        const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>ai-kit OAuth 2.1 演示登录</title>
<style>body{font-family:system-ui,sans-serif;max-width:460px;margin:48px auto;padding:24px;border:1px solid #ddd;border-radius:12px}
button{padding:10px 18px;font-size:15px;border-radius:8px;border:0;background:#111;color:#fff;cursor:pointer;margin-top:12px}
label{display:block;margin:10px 0}</style></head><body>
<h2>ai-kit OAuth 2.1 本地演示登录</h2>
<p>客户端 <code>${escapeHtml(clientId)}</code> 申请权限：<code>${escapeHtml(scope)}</code></p>
<form method="POST" action="/oauth/authorize/approve">
  <input type="hidden" name="redirect_uri" value="${escapeHtml(redirectUri)}">
  <input type="hidden" name="state" value="${escapeHtml(state)}">
  <input type="hidden" name="code_challenge" value="${escapeHtml(codeChallenge)}">
  <input type="hidden" name="client_id" value="${escapeHtml(clientId)}">
  <input type="hidden" name="scope" value="${escapeHtml(scope)}">
  <input type="hidden" name="resource" value="${escapeHtml(resource)}">
  <label><input type="radio" name="account" value="alice" checked> <strong>Alice Chen</strong>（管理员：读写工具）</label>
  <label><input type="radio" name="account" value="bob"> <strong>Bob Lin</strong>（普通成员：只读工具）</label>
  <button type="submit">同意授权并登录</button>
</form></body></html>`;
        return new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } });
      }

      if (request.method === "POST" && pathname === "/oauth/authorize/approve") {
        const form = new URLSearchParams(await request.text());
        const redirectUri = form.get("redirect_uri") ?? "";
        const state = form.get("state") ?? "";
        const codeChallenge = form.get("code_challenge") ?? "";
        const clientId = form.get("client_id") ?? "demo-client";
        const scope = form.get("scope") ?? "tools.read tools.write offline_access";
        const resource = form.get("resource") || undefined;
        const subject = form.get("account") === "bob" ? "bob" : "alice";

        const code = `ac_${randomBytes(16).toString("base64url")}`;
        authCodes.set(code, {
          code,
          clientId,
          redirectUri,
          codeChallenge,
          subject,
          scope,
          resource,
          expiresAtMs: Date.now() + 120_000,
        });

        const target = new URL(redirectUri);
        target.searchParams.set("code", code);
        target.searchParams.set("state", state);
        return Response.redirect(target.toString(), 302);
      }

      // 4. RFC 8628 Device Authorization Grant
      if (request.method === "POST" && pathname === "/oauth/device") {
        const form = new URLSearchParams(await request.text());
        const scope = form.get("scope") || "tools.read tools.write offline_access";
        const resource = form.get("resource") || undefined;
        const deviceCode = `dc_${randomBytes(16).toString("base64url")}`;
        const userCode = `${randomBytes(2).toString("hex").toUpperCase()}-${randomBytes(2).toString("hex").toUpperCase()}`;

        deviceCodes.set(deviceCode, {
          deviceCode,
          userCode,
          scope,
          resource,
          approvedSubject: options.autoApproveDeviceAs,
          expiresAtMs: Date.now() + 300_000,
        });

        return Response.json({
          device_code: deviceCode,
          user_code: userCode,
          verification_uri: `${baseUrl}/device`,
          verification_uri_complete: `${baseUrl}/device?user_code=${encodeURIComponent(userCode)}`,
          expires_in: 300,
          interval: 1,
        });
      }

      if (request.method === "GET" && pathname === "/device") {
        const preset = url.searchParams.get("user_code") ?? "";
        const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>设备码授权确认</title>
<style>body{font-family:system-ui,sans-serif;max-width:460px;margin:48px auto;padding:24px;border:1px solid #ddd;border-radius:12px}
input[type=text]{padding:8px;width:100%;font-size:16px;margin:8px 0}
button{padding:10px 18px;font-size:15px;border-radius:8px;border:0;background:#111;color:#fff;cursor:pointer;margin-top:12px}
label{display:block;margin:8px 0}</style></head><body>
<h2>ai-kit 设备码授权（RFC 8628）</h2>
<form method="POST" action="/device/approve">
  <label>设备确认码：<input type="text" name="user_code" value="${escapeHtml(preset)}" required></label>
  <label><input type="radio" name="account" value="alice" checked> <strong>Alice Chen</strong>（管理员）</label>
  <label><input type="radio" name="account" value="bob"> <strong>Bob Lin</strong>（只读成员）</label>
  <button type="submit">批准设备登录</button>
</form></body></html>`;
        return new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } });
      }

      if (request.method === "POST" && pathname === "/device/approve") {
        const form = new URLSearchParams(await request.text());
        const userCode = (form.get("user_code") ?? "").trim().toUpperCase();
        const subject = form.get("account") === "bob" ? "bob" : "alice";
        for (const pending of deviceCodes.values()) {
          if (pending.userCode === userCode) {
            pending.approvedSubject = subject;
            return new Response(
              `<!doctype html><meta charset="utf-8"><h3>已批准 ${escapeHtml(subject)} 登录，可以返回终端。</h3>`,
              { headers: { "content-type": "text/html; charset=utf-8" } },
            );
          }
        }
        return new Response("Invalid or expired user_code", { status: 400 });
      }

      // 5. OAuth 2.1 Token Endpoint (authorization_code + PKCE, device_code, refresh_token, client_credentials)
      if (request.method === "POST" && pathname === "/oauth/token") {
        const form = new URLSearchParams(await request.text());
        const grantType = form.get("grant_type");

        if (grantType === "authorization_code") {
          const code = form.get("code") ?? "";
          const verifier = form.get("code_verifier") ?? "";
          const redirectUri = form.get("redirect_uri") ?? "";
          const pending = authCodes.get(code);
          authCodes.delete(code);
          if (
            !pending ||
            Date.now() >= pending.expiresAtMs ||
            pending.redirectUri !== redirectUri
          ) {
            return Response.json(
              {
                error: "invalid_grant",
                error_description: "Invalid or expired authorization code",
              },
              { status: 400 },
            );
          }
          const computedChallenge = createHash("sha256").update(verifier).digest("base64url");
          if (computedChallenge !== pending.codeChallenge) {
            return Response.json(
              { error: "invalid_grant", error_description: "PKCE code_verifier mismatch" },
              { status: 400 },
            );
          }
          const minted = await mintSessionTokens(pending.subject, {
            scope: pending.scope,
            resource: form.get("resource") ?? pending.resource,
          });
          return Response.json({
            access_token: minted.accessToken,
            token_type: "Bearer",
            expires_in: minted.expiresIn,
            refresh_token: minted.refreshToken,
            scope: minted.scope,
          });
        }

        if (grantType === "urn:ietf:params:oauth:grant-type:device_code") {
          const deviceCode = form.get("device_code") ?? "";
          const pending = deviceCodes.get(deviceCode);
          if (!pending || Date.now() >= pending.expiresAtMs) {
            deviceCodes.delete(deviceCode);
            return Response.json({ error: "expired_token" }, { status: 400 });
          }
          if (pending.denied) {
            deviceCodes.delete(deviceCode);
            return Response.json({ error: "access_denied" }, { status: 400 });
          }
          if (!pending.approvedSubject) {
            return Response.json({ error: "authorization_pending" }, { status: 400 });
          }
          deviceCodes.delete(deviceCode);
          const minted = await mintSessionTokens(pending.approvedSubject, {
            scope: pending.scope,
            resource: form.get("resource") ?? pending.resource,
          });
          return Response.json({
            access_token: minted.accessToken,
            token_type: "Bearer",
            expires_in: minted.expiresIn,
            refresh_token: minted.refreshToken,
            scope: minted.scope,
          });
        }

        if (grantType === "refresh_token") {
          const rt = form.get("refresh_token") ?? "";
          const record = refreshTokens.get(rt);
          if (!record || record.revoked) {
            return Response.json(
              { error: "invalid_grant", error_description: "Refresh token invalid or revoked" },
              { status: 400 },
            );
          }
          // Rotate refresh token (OAuth 2.1 best practice)
          record.revoked = true;
          const minted = await mintSessionTokens(record.subject, {
            scope: form.get("scope") || record.scope,
            resource: form.get("resource") ?? record.resource,
          });
          return Response.json({
            access_token: minted.accessToken,
            token_type: "Bearer",
            expires_in: minted.expiresIn,
            refresh_token: minted.refreshToken,
            scope: minted.scope,
          });
        }

        if (grantType === "client_credentials") {
          const subject = form.get("client_id") === "bob-ci" ? "bob" : "alice";
          const minted = await mintSessionTokens(subject, {
            scope: form.get("scope") || "tools.read tools.write",
            resource: form.get("resource") ?? undefined,
          });
          return Response.json({
            access_token: minted.accessToken,
            token_type: "Bearer",
            expires_in: minted.expiresIn,
            scope: minted.scope,
          });
        }

        return Response.json({ error: "unsupported_grant_type" }, { status: 400 });
      }

      // 6. RFC 7662 Token Introspection
      if (request.method === "POST" && pathname === "/oauth/introspect") {
        const form = new URLSearchParams(await request.text());
        const tok = form.get("token") ?? "";
        const rec = activeTokens.get(tok);
        if (!rec || rec.revoked || Date.now() >= rec.expiresAtMs) {
          return Response.json({ active: false });
        }
        const acct = ACCOUNTS[rec.subject as "alice" | "bob"] ?? ACCOUNTS.alice;
        return Response.json({
          active: true,
          sub: acct.subject,
          name: acct.name,
          email: acct.email,
          scope: rec.scope,
          exp: Math.floor(rec.expiresAtMs / 1000),
          ...(rec.resource ? { aud: rec.resource } : {}),
        });
      }

      // 7. RFC 7009 Token Revocation
      if (request.method === "POST" && pathname === "/oauth/revoke") {
        const form = new URLSearchParams(await request.text());
        const tok = form.get("token") ?? "";
        const access = activeTokens.get(tok);
        if (access) access.revoked = true;
        const refresh = refreshTokens.get(tok);
        if (refresh) refresh.revoked = true;
        return new Response(null, { status: 200 });
      }

      // 8. OIDC UserInfo
      if (request.method === "GET" && pathname === "/oauth/userinfo") {
        const auth = authenticateBearer(request);
        if (!auth) return Response.json({ message: "Unauthorized" }, { status: 401 });
        const acct = ACCOUNTS[auth.subject as "alice" | "bob"] ?? ACCOUNTS.alice;
        return Response.json({
          sub: acct.subject,
          name: acct.name,
          email: acct.email,
        });
      }

      // 9. Dynamic Account-Scoped Tool Catalog (`GET /v1/tools` with ETag / 304)
      if (request.method === "GET" && pathname === "/v1/tools") {
        const auth = authenticateBearer(request);
        if (!auth) {
          return Response.json({ message: "Access token missing or expired" }, { status: 401 });
        }
        const catalog = getCatalogFor(auth.subject);
        if (request.headers.get("if-none-match") === catalog.etag) {
          return new Response(null, { status: 304, headers: { etag: catalog.etag } });
        }
        return Response.json(
          { version: catalog.version, tools: catalog.tools },
          { headers: { etag: catalog.etag } },
        );
      }

      // 10. Unified Tool Invocation (`POST /v1/tools/:name/invoke`)
      const invokeMatch = /^\/v1\/tools\/([^/]+)\/invoke$/.exec(pathname);
      if (request.method === "POST" && invokeMatch?.[1]) {
        const auth = authenticateBearer(request);
        if (!auth) {
          return Response.json({ message: "Access token missing or expired" }, { status: 401 });
        }
        const toolName = decodeURIComponent(invokeMatch[1]);
        try {
          return await handleToolInvoke(
            auth.subject,
            toolName,
            await request.json().catch(() => null),
            request.headers.get("x-dry-run"),
            request.headers.get("idempotency-key"),
          );
        } catch (error) {
          if (!(error instanceof AiKitError)) throw error;
          const status = error.code ?? (error.subtype === "idempotency_conflict" ? 409 : 400);
          return Response.json(error, { status });
        }
      }

      // 11. Declarative REST business endpoint (`GET /api/docs/:id`, bound by `docs.get`)
      const docMatch = /^\/api\/docs\/([^/]+)$/.exec(pathname);
      if (request.method === "GET" && docMatch?.[1]) {
        const auth = authenticateBearer(request);
        if (!auth) {
          return Response.json({ message: "Access token missing or expired" }, { status: 401 });
        }
        const allowed = accountTools.get(auth.subject) ?? [];
        if (!allowed.includes("docs.get")) {
          return Response.json(
            { subtype: "tool_disabled", message: "docs.get disabled" },
            { status: 403 },
          );
        }
        const id = decodeURIComponent(docMatch[1]);
        const found = docs.find((d) => d.id === id);
        if (!found) {
          return Response.json({ message: `Document "${id}" not found` }, { status: 404 });
        }
        return Response.json(found);
      }

      // 12. Admin endpoint to dynamically enable a tool for an account (demo helper)
      if (request.method === "POST" && pathname === "/admin/tools/enable") {
        const body = (await request.json().catch(() => ({}))) as {
          subject?: string;
          tool?: string;
        };
        if (!body.subject || !body.tool || !Object.hasOwn(toolRegistry, body.tool)) {
          return Response.json({ message: "Invalid subject or tool" }, { status: 400 });
        }
        await enableToolFor(body.subject, body.tool);
        return Response.json({
          ok: true,
          subject: body.subject,
          tools: accountTools.get(body.subject),
        });
      }

      return Response.json({ message: "Not Found" }, { status: 404 });
    },
  });

  baseUrl = `http://${hostname}:${server.port}`;

  return {
    baseUrl,
    port: server.port ?? requestedPort,
    accounts: ACCOUNTS,
    async issueTokenFor(subject, opts) {
      const minted = await mintSessionTokens(subject, opts);
      return { accessToken: minted.accessToken, refreshToken: minted.refreshToken };
    },
    expireAccessTokensFor(subject) {
      for (const rec of activeTokens.values()) {
        if (rec.subject === subject) {
          rec.expiresAtMs = Date.now() - 1_000;
        }
      }
    },
    setAccountTools,
    enableToolFor,
    async stop() {
      await server.stop(true);
    },
  };
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
