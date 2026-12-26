import { fetchBounded } from "../http/transport.js";
import { createHash } from "node:crypto";
import { ApiError } from "../errors/index.js";
import { encodeBasicAuth, validateTimeoutMs, type FetchLike } from "../http/index.js";
import { isPlainRecord } from "../tool/json.js";
import type { AuthIdentity } from "../tool/types.js";
import { assertSafeOAuthUrl } from "./metadata.js";
import {
  assertNotAborted,
  MAX_AUTH_BODY_BYTES,
  raceCallerSignal,
  type BearerTokenVerifier,
} from "./bearer.js";
import { validateClaimsToIdentity } from "./claims.js";

export interface IntrospectionVerifierOptions {
  introspectionEndpoint: string;
  clientId?: string;
  clientSecret?: string;
  /** RFC 8707 expected resource URI: when set, `aud` MUST be present and include this exact URI. */
  expectedResource?: string;
  timeoutMs?: number;
  cacheTtlMs?: number;
  maxCacheEntries?: number;
  fetch?: FetchLike;
}

/**
 * RFC 7662 OAuth 2.0 Token Introspection verifier for multi-tenant Remote MCP:
 * - Strict RFC 8707 `aud` enforcement (fails closed when `aud` is missing).
 * - Strict unique subject enforcement (never collapses unrelated tenants to a shared string).
 * - SHA-256 hashed LRU cache keys + in-flight singleflight deduplication.
 * - Composes caller `AbortSignal` with hard `timeoutMs` and distinguishes AS outages (throws) from invalid tokens (`null`).
 */
export function createIntrospectionVerifier(
  options: IntrospectionVerifierOptions,
): BearerTokenVerifier {
  const introspectionEndpoint = assertSafeOAuthUrl(
    options.introspectionEndpoint,
    "introspectionEndpoint",
  );
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? 10_000;
  validateTimeoutMs(timeoutMs);
  const ttlMs = options.cacheTtlMs ?? 30_000;
  const maxEntries = Math.max(0, Math.floor(options.maxCacheEntries ?? 1000));

  const cache = new Map<string, { identity: AuthIdentity; cachedUntil: number }>();
  const inflight = new Map<string, Promise<AuthIdentity | null>>();

  return async (token: string, signal?: AbortSignal): Promise<AuthIdentity | null> => {
    assertNotAborted(signal);
    const tokenKey = sha256Hex(token);
    const now = Date.now();

    if (maxEntries > 0 && ttlMs > 0) {
      const hit = cache.get(tokenKey);
      if (hit) {
        if (hit.cachedUntil > now) {
          // True LRU: refresh recency on hit
          cache.delete(tokenKey);
          cache.set(tokenKey, hit);
          return hit.identity;
        }
        cache.delete(tokenKey);
      }
    }

    const existing = inflight.get(tokenKey);
    if (existing) return raceCallerSignal(existing, signal);

    const task = (async (): Promise<AuthIdentity | null> => {
      const headers: Record<string, string> = {
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
      };
      const form = new URLSearchParams({ token });
      if (options.clientId && options.clientSecret) {
        headers.authorization = encodeBasicAuth(options.clientId, options.clientSecret);
      } else if (options.clientId) {
        form.set("client_id", options.clientId);
      }

      const { response: res, bytes } = await fetchBounded(
        fetchImpl,
        introspectionEndpoint,
        { method: "POST", headers, body: form.toString() },
        timeoutMs,
        MAX_AUTH_BODY_BYTES,
        { subtype: "introspection_network_error", message: "Token introspection network failure" },
      );

      if (res.status >= 500 || res.status === 429) {
        throw new ApiError({
          subtype: "introspection_unavailable",
          code: res.status,
          retryable: true,
          message: `Token introspection service unavailable (HTTP ${res.status})`,
        });
      }
      if (!res.ok) {
        throw new ApiError({
          subtype: "introspection_rejected",
          code: res.status,
          retryable: false,
          message: `Token introspection failed with HTTP ${res.status}`,
        });
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(new TextDecoder("utf-8").decode(bytes));
      } catch (cause) {
        throw new ApiError({
          subtype: "introspection_invalid_json",
          code: 502,
          retryable: true,
          message: "Token introspection returned invalid JSON",
          cause,
        });
      }

      if (!isPlainRecord(parsed) || parsed.active !== true) return null;

      const identity = validateClaimsToIdentity(parsed, token, {
        expectedResource: options.expectedResource,
      });
      if (!identity) return null;

      if (maxEntries > 0 && ttlMs > 0) {
        cache.delete(tokenKey);
        if (cache.size >= maxEntries) {
          const oldest = cache.keys().next().value;
          if (oldest !== undefined) cache.delete(oldest);
        }
        const nowDone = Date.now();
        const cachedUntil = identity.expiresAt
          ? Math.min(nowDone + ttlMs, identity.expiresAt)
          : nowDone + ttlMs;
        if (cachedUntil > nowDone) cache.set(tokenKey, { identity, cachedUntil });
      }

      return identity;
    })().finally(() => {
      inflight.delete(tokenKey);
    });

    inflight.set(tokenKey, task);
    return raceCallerSignal(task, signal);
  };
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
