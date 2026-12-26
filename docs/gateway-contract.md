# Gateway & OAuth 2.1 Contract Specification

This document defines the HTTP and OAuth 2.1 contract expected by `@myriosx/toolkit/core` (`createHttpCatalog`, `createGatewayInvoker`, `createOAuth21Manager`) and `@myriosx/toolkit/mcp` (`createHttpMcpHandler`). Any gateway implementing these endpoints automatically works across CLI, Local MCP, and Remote HTTP MCP.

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

Every successful catalog response needs a nonblank string `version`. The SDK uses this value for invocation headers and search cursors. Missing versions and the former `catalogVersion` alias alone fail with `invalid_catalog_response`. Custom parsers must supply the same field.

### Tool policies

Every tool in the HTTP catalog must supply `policy`. A read uses exactly `{ "mode": "read" }`. A write uses `"mode": "write"` and may declare the fields below. Extra policy fields and invalid values reject the entire response with `invalid_catalog_response`. This includes responses returned by a custom `parseResponse` callback. A rejected replacement invalidates the previous cached snapshot.

| Write field         | Accepted values                                                                                 |
| ------------------- | ----------------------------------------------------------------------------------------------- |
| `confirmation`      | `"required"` or `"none"`                                                                        |
| `idempotency`       | `"required"` or `"optional"`                                                                    |
| `idempotencyHeader` | `"Idempotency-Key"` or a permitted `X-*` header                                                 |
| `retryOn401`        | Boolean, defaults to false. True requires `idempotency: "required"` and upstream deduplication. |
| `dryRun`            | Boolean                                                                                         |
| `sensitiveFields`   | Array of JSON Pointer strings starting with `/`, using `~0` and `~1` for escapes                |

For declarative REST bindings, pair GET with a read policy and POST, PUT, PATCH or DELETE with a write policy. The unified invocation endpoint uses POST for both modes. If supplied, `inputSchema` must be an object schema. An omitted schema in the default HTTP format accepts object input.

Supply the required version and policy fields before upgrading clients. A new cache namespace forces a fresh catalog read.

### Catalog consistency

Tool names must be unique within one remote response. A remote tool takes precedence over a local tool with the same name. A forced refresh can use conditional GET. If that request fails, the error reaches the caller. Ordinary reads may reuse a stale snapshot on a retryable network or API error when `staleOnError` is enabled. The snapshot carries `offlineError` for that read only. A miss after failed revalidation reports the upstream failure. A miss in a still-fresh cached snapshot triggers one conditional lookup in `get`, `describe` or dispatch.

The SDK caches one snapshot per gateway, catalog path, subject and normalized scope set. A public request has a distinct identity. The cache checks three revisions for the gateway, subject and scope set. An omitted invalidation target changes the gateway revision. An identity without scopes changes the subject revision. An identity with scopes changes only the matching scope set. HTTP MCP change notifications invalidate every scope set for the named subject.

The current cache namespace starts cold after an upgrade. Earlier catalog snapshots are ignored. Shared adapters must support read-after-write consistency for each key. The built-in LRU stores revision markers separately from data slots. A custom store can provide a shared `revisions` store for the same purpose.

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
  - `401` indicates an expired or invalid token. CLI and local MCP allow one refresh for discovery, reads and previews. [Committed writes require explicit replay support](operations.md#retrying-after-a-401). Returning `retryable: false` at the top level or in `error` disables this retry. Remote MCP leaves credential renewal to the caller.
  - `403` with `{ "subtype": "tool_disabled", "message": "..." }`: admin disabled this tool for the account; client invalidates cached catalog immediately.
  - `409` with `{ "subtype": "catalog_outdated", "message": "..." }`: tool schema changed; client invalidates cached catalog.
  - `409` with `{ "subtype": "idempotency_conflict" }` means a prior operation used this key for different input. Automatic retries cannot resolve it.

An exact gateway envelope contains `data` and optional `meta`. Its data must be an object, array or null and its metadata must be an object. A malformed envelope fails with a non-retryable `contract_violation`. A business object with additional fields retains all its fields. For any error status, a top-level or nested `retryable: false` also prevents stale catalog reuse.

Gateways without a unified `/invoke` endpoint may supply an `http: { method, path, payload? }` binding per tool. GET bindings require query parameters. Declaring `payload: "body"` on GET rejects the catalog because the HTTP client cannot deliver those fields. A non-GET REST preview is computed locally and sends no mutation.
