# Gateway & OAuth 2.1 Contract Specification

This document defines the HTTP and OAuth 2.1 contract expected by `@ai-kit/core` (`createHttpCatalog`, `createGatewayInvoker`, `createOAuth21Manager`) and `@ai-kit/mcp` (`createHttpMcpHandler`). Any gateway implementing these endpoints automatically works across CLI, Local MCP, and Remote HTTP MCP.

## 1. OAuth 2.1 Endpoints (Latest Standards)

### Authorization Server Metadata (RFC 8414)

- `GET /.well-known/oauth-authorization-server` (or `/.well-known/openid-configuration`)
- Advertises `issuer`, `token_endpoint`, and optional `authorization_endpoint`, `device_authorization_endpoint`, `revocation_endpoint`, `registration_endpoint`, `userinfo_endpoint`, `jwks_uri`, `code_challenge_methods_supported: ["S256"]`.
- If a gateway does not expose `.well-known` metadata, SDK consumers can supply explicit `endpoints` overrides.

### Supported Flows & Standards

- **Authorization Code + PKCE (`S256` only)** with RFC 8252 exact loopback (`http://127.0.0.1:<port>/callback`) and `state` verification.
- **Device Authorization Grant (RFC 8628)** for headless terminals and agent split-flow login.
- **Client Credentials** for M2M / CI usage.
- **Resource Indicators (RFC 8707)**: `resource` parameter sent in authorization & token requests to bind tokens to the target gateway / MCP server.
- **Dynamic Client Registration (RFC 7591)**: initial access token passed in `Authorization: Bearer <token>`.
- **Token Revocation (RFC 7009)**: called best-effort on logout.
- **Protected Resource Metadata (RFC 9728)**: Remote MCP exposes `GET /.well-known/oauth-protected-resource` and challenges unauthenticated requests with `401` + `WWW-Authenticate: Bearer resource_metadata="..."`.
- **UserInfo**: returns standard OIDC `sub`, `name`, `email` (SDK also falls back to `open_id` and supports `mapUserInfo`).

## 2. Dynamic Account-Scoped Tool Catalog

### `GET /v1/tools`

- Request headers:
  - `Authorization: Bearer <access_token>`
  - `If-None-Match: "<etag>"` (optional conditional refresh)
- Responses:
  - `304 Not Modified` when the account's tool catalog has not changed.
  - `200 OK` with `ETag` header and JSON body:

```json
{
  "version": "2026-12-13.1",
  "tools": [
    {
      "name": "orders.list",
      "group": "orders",
      "description": "List orders visible to the current account",
      "inputSchema": {
        "type": "object",
        "properties": {
          "status": { "type": "string", "enum": ["paid", "unpaid"] },
          "limit": { "type": "integer", "minimum": 1, "maximum": 100 }
        },
        "additionalProperties": false
      },
      "policy": { "mode": "read" },
      "examples": [{ "status": "paid", "limit": 10 }],
      "usageHint": "Use meta.pagination.nextToken for subsequent pages."
    }
  ]
}
```

## 3. Unified Tool Invocation

### `POST /v1/tools/:name/invoke`

- Request headers:
  - `Authorization: Bearer <access_token>`
  - `X-Trace-Id: <uuid>`
  - `X-AI-Kit-Channel: cli | mcp-stdio | mcp-http | sdk`
  - `X-Catalog-Version: <version>` (optional)
  - `X-Dry-Run: true` (when previewing a write)
  - `Idempotency-Key: <key>` (or tool-defined `policy.idempotencyHeader`)
- Request body:
  ```json
  { "input": { "status": "paid", "limit": 10 }, "dryRun": false }
  ```
- Success response (`200 OK`):
  ```json
  {
    "data": [{ "id": "o_1001", "status": "paid" }],
    "meta": { "count": 1, "pagination": { "complete": true } }
  }
  ```
- Dynamic enforcement error responses (gateway authoritative):
  - `401`: expired/invalid token (triggers singleflight refresh on CLI / Local MCP; returned to client on Remote MCP).
  - `403` with `{ "subtype": "tool_disabled", "message": "..." }`: admin disabled this tool for the account; client invalidates cached catalog immediately.
  - `409` with `{ "subtype": "catalog_outdated", "message": "..." }`: tool schema changed; client invalidates cached catalog.

_(Fallback: gateways without a unified `/invoke` endpoint may include an optional `http: { method, path, payload? }` binding on each tool descriptor in `/v1/tools`.)_
