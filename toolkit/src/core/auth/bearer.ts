import { createHash } from "node:crypto";
import { ApiError, NetworkError } from "../errors/index.js";
import {
  encodeBasicAuth,
  readBoundedResponseBytes,
  validateTimeoutMs,
  type FetchLike,
} from "../http/client.js";
import { isPlainRecord } from "../tool/validate.js";
import type { AuthIdentity } from "../tool/types.js";
import { assertSafeOAuthUrl } from "./metadata.js";
import type { AuthResolver } from "./types.js";

const MAX_AUTH_BODY_BYTES = 512 * 1024;

/** Extract OAuth 2.1 Bearer token strictly from `Authorization` header (never query params). */
export function extractBearerToken(request: Request): string | null {
  const header = request.headers.get("authorization");
  if (!header) return null;
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match?.[1] ?? null;
}

/** Stateless per-request AuthResolver used by multi-tenant Remote HTTP MCP servers. */
export function createRequestBearerResolver(identity: AuthIdentity): AuthResolver {
  return {
    mode: "bearer",
    required: true,
    async resolve() {
      return identity;
    },
  };
}

/**
 * Returns `AuthIdentity` when valid, `null` when token is invalid/inactive/wrong-audience,
 * and throws `ApiError`/`NetworkError` on transient Authorization Server outages (mapped to 503).
 */
export type BearerTokenVerifier = (
  token: string,
  signal?: AbortSignal,
) => Promise<AuthIdentity | null>;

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

      const deadline = AbortSignal.timeout(timeoutMs);
      let res: Response;
      let bytes: Uint8Array;
      try {
        res = await fetchImpl(introspectionEndpoint, {
          method: "POST",
          headers,
          body: form.toString(),
          signal: deadline,
          redirect: "error",
        });
        bytes = await readBoundedResponseBytes(res, MAX_AUTH_BODY_BYTES, deadline);
      } catch (cause) {
        if (cause instanceof NetworkError) throw cause;
        throw new NetworkError({
          subtype: deadline.aborted ? "timeout" : "introspection_network_error",
          message: deadline.aborted
            ? `Token introspection timed out (${timeoutMs}ms)`
            : "Token introspection network failure",
          retryable: true,
          cause,
        });
      }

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

export interface JwksVerifierOptions {
  jwksUri: string;
  issuer: string;
  /** RFC 8707 expected resource URI (required `aud` claim match). */
  expectedResource?: string;
  jwksCacheTtlMs?: number;
  /** Minimum cooldown (ms) between forced JWKS refreshes triggered by unknown `kid`s. Default 15_000. */
  jwksRefreshCooldownMs?: number;
  timeoutMs?: number;
  fetch?: FetchLike;
}

interface JwkEntry {
  kty: string;
  kid?: string;
  alg?: string;
  use?: string;
  crv?: string;
  key_ops?: string[];
  [key: string]: unknown;
}

/**
 * Stateless local JWT/JWKS verifier (RS256 & ES256 via Web Crypto `crypto.subtle`, zero deps).
 * Eliminates per-request introspection RTT on high-throughput Remote MCP servers.
 */
export function createJwksBearerVerifier(options: JwksVerifierOptions): BearerTokenVerifier {
  const jwksUri = assertSafeOAuthUrl(options.jwksUri, "jwksUri");
  const expectedIssuer = assertSafeOAuthUrl(options.issuer, "issuer").replace(/\/+$/, "");
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const jwksTtlMs = options.jwksCacheTtlMs ?? 300_000;
  const refreshCooldownMs = Math.max(0, options.jwksRefreshCooldownMs ?? 15_000);
  const timeoutMs = options.timeoutMs ?? 10_000;
  validateTimeoutMs(timeoutMs);

  interface CachedJwks {
    fetchedAt: number;
    keys: JwkEntry[];
    importedKeys: Map<string, Promise<CryptoKey | null>>;
  }

  let cachedKeys: CachedJwks | null = null;
  let lastForcedRefreshAt = 0;
  let jwksInflight: Promise<CachedJwks> | null = null;

  async function loadKeys(forceRefresh = false): Promise<{ jwks: CachedJwks; fetched: boolean }> {
    const now = Date.now();
    if (!forceRefresh && cachedKeys && now - cachedKeys.fetchedAt < jwksTtlMs) {
      return { jwks: cachedKeys, fetched: false };
    }
    if (
      forceRefresh &&
      cachedKeys &&
      refreshCooldownMs > 0 &&
      now - lastForcedRefreshAt < refreshCooldownMs
    ) {
      return { jwks: cachedKeys, fetched: false };
    }
    if (jwksInflight) {
      const jwks = await jwksInflight;
      return { jwks, fetched: true };
    }

    const isForced = forceRefresh;
    jwksInflight = (async (): Promise<CachedJwks> => {
      const deadline = AbortSignal.timeout(timeoutMs);
      let res: Response;
      let bytes: Uint8Array;
      try {
        res = await fetchImpl(jwksUri, {
          method: "GET",
          headers: { accept: "application/json" },
          signal: deadline,
          redirect: "error",
        });
        bytes = await readBoundedResponseBytes(res, MAX_AUTH_BODY_BYTES, deadline);
      } catch (cause) {
        if (cause instanceof NetworkError) throw cause;
        throw new NetworkError({
          subtype: deadline.aborted ? "timeout" : "jwks_network_error",
          message: "Failed to fetch JWKS",
          retryable: true,
          cause,
        });
      }
      if (!res.ok) {
        throw new ApiError({
          subtype: "jwks_unavailable",
          code: res.status,
          retryable: true,
          message: `JWKS endpoint returned HTTP ${res.status}`,
        });
      }
      let doc: unknown;
      try {
        doc = JSON.parse(new TextDecoder("utf-8").decode(bytes));
      } catch (cause) {
        throw new ApiError({
          subtype: "jwks_invalid",
          code: 502,
          retryable: true,
          message: "JWKS endpoint returned invalid JSON",
          cause,
        });
      }
      if (!isPlainRecord(doc) || !Array.isArray(doc.keys)) {
        throw new ApiError({
          subtype: "jwks_invalid",
          code: 502,
          retryable: true,
          message: "Invalid JWKS document",
        });
      }
      const keys = doc.keys.filter(
        (k): k is JwkEntry => isPlainRecord(k) && typeof k.kty === "string",
      );
      const loadedAt = Date.now();
      const next: CachedJwks = { fetchedAt: loadedAt, keys, importedKeys: new Map() };
      cachedKeys = next;
      // Record forced-refresh cooldown ONLY after a successful fetch so transient JWKS outages never poison recovery.
      if (isForced) {
        lastForcedRefreshAt = loadedAt;
      }
      return next;
    })().finally(() => {
      jwksInflight = null;
    });

    const jwks = await jwksInflight;
    return { jwks, fetched: true };
  }

  function getImportedKey(
    jwks: CachedJwks,
    alg: "RS256" | "ES256",
    keyIndex: number,
  ): Promise<CryptoKey | null> {
    const cacheKey = `${alg}:${keyIndex}`;
    let pending = jwks.importedKeys.get(cacheKey);
    if (!pending) {
      const jwk = jwks.keys[keyIndex]!;
      const importAlg =
        alg === "RS256"
          ? { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }
          : { name: "ECDSA", namedCurve: "P-256" };
      pending = crypto.subtle.importKey("jwk", jwk, importAlg, false, ["verify"]).catch(() => null);
      jwks.importedKeys.set(cacheKey, pending);
    }
    return pending;
  }

  return async (token: string, signal?: AbortSignal): Promise<AuthIdentity | null> => {
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    const [headerB64, payloadB64, sigB64] = parts as [string, string, string];
    if (!headerB64 || !payloadB64 || !sigB64) return null;

    let rawHeader: unknown;
    let rawPayload: unknown;
    try {
      rawHeader = JSON.parse(Buffer.from(headerB64, "base64url").toString("utf8"));
      rawPayload = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8"));
    } catch {
      return null;
    }
    if (!isPlainRecord(rawHeader) || !isPlainRecord(rawPayload)) return null;
    const header = rawHeader;
    const payload = rawPayload;

    // RFC 7515 §4.1.11: Reject JWS carrying critical header extensions not understood by this verifier.
    if (header.crit !== undefined) return null;

    const alg = typeof header.alg === "string" ? header.alg : "";
    if (alg !== "RS256" && alg !== "ES256") return null;
    if (header.kid !== undefined && (typeof header.kid !== "string" || !header.kid)) return null;
    const kid = header.kid;

    const iss = typeof payload.iss === "string" ? payload.iss.replace(/\/+$/, "") : "";
    if (iss !== expectedIssuer) return null;

    const nowSec = Math.floor(Date.now() / 1000);
    if (
      payload.nbf !== undefined &&
      (typeof payload.nbf !== "number" ||
        !Number.isFinite(payload.nbf) ||
        payload.nbf > nowSec + 30)
    ) {
      return null;
    }
    if (typeof payload.exp !== "number" || !Number.isFinite(payload.exp) || payload.exp <= nowSec) {
      return null;
    }

    const identity = validateClaimsToIdentity(payload, token, {
      expectedResource: options.expectedResource,
    });
    if (!identity) return null;

    assertNotAborted(signal);
    let loaded = await raceCallerSignal(loadKeys(false), signal);
    let candidateIndices = findMatchingJwkIndices(loaded.jwks.keys, alg, kid);
    if (candidateIndices.length === 0 && !loaded.fetched) {
      assertNotAborted(signal);
      loaded = await raceCallerSignal(loadKeys(true), signal);
      candidateIndices = findMatchingJwkIndices(loaded.jwks.keys, alg, kid);
    }
    if (candidateIndices.length === 0) return null;

    const signingInput = new TextEncoder().encode(`${headerB64}.${payloadB64}`);
    const sigBytes = Buffer.from(sigB64, "base64url");
    const sigCopy = new Uint8Array(sigBytes.byteLength);
    sigCopy.set(sigBytes);

    for (const idx of candidateIndices) {
      const cryptoKey = await getImportedKey(loaded.jwks, alg, idx);
      if (cryptoKey && (await verifyJwtWithKey(alg, cryptoKey, signingInput, sigCopy))) {
        return identity;
      }
    }

    if (!loaded.fetched && !kid) {
      assertNotAborted(signal);
      const refreshed = await raceCallerSignal(loadKeys(true), signal);
      if (refreshed.fetched) {
        for (const idx of findMatchingJwkIndices(refreshed.jwks.keys, alg, kid)) {
          const cryptoKey = await getImportedKey(refreshed.jwks, alg, idx);
          if (cryptoKey && (await verifyJwtWithKey(alg, cryptoKey, signingInput, sigCopy))) {
            return identity;
          }
        }
      }
    }

    return null;
  };
}

function findMatchingJwkIndices(
  keys: readonly JwkEntry[],
  alg: "RS256" | "ES256",
  kid?: string,
): number[] {
  const expectedKty = alg === "RS256" ? "RSA" : "EC";
  const matches: number[] = [];
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]!;
    if (key.kty !== expectedKty) continue;
    if (key.use !== undefined && key.use !== "sig") continue;
    if (key.alg !== undefined && key.alg !== alg) continue;
    if (alg === "ES256" && key.crv !== "P-256") continue;
    if (
      key.key_ops !== undefined &&
      (!Array.isArray(key.key_ops) || !key.key_ops.includes("verify"))
    ) {
      continue;
    }
    if (kid !== undefined && key.kid !== kid) continue;
    matches.push(i);
  }
  return matches;
}

async function verifyJwtWithKey(
  alg: "RS256" | "ES256",
  cryptoKey: CryptoKey,
  data: Uint8Array<ArrayBuffer>,
  signature: Uint8Array<ArrayBuffer>,
): Promise<boolean> {
  try {
    const verifyAlg = alg === "RS256" ? "RSASSA-PKCS1-v1_5" : { name: "ECDSA", hash: "SHA-256" };
    return await crypto.subtle.verify(verifyAlg, cryptoKey, signature, data);
  } catch {
    return false;
  }
}

function validateClaimsToIdentity(
  claims: Record<string, unknown>,
  token: string,
  options: { expectedResource?: string },
): AuthIdentity | null {
  const now = Date.now();
  if (
    claims.exp !== undefined &&
    (typeof claims.exp !== "number" || !Number.isFinite(claims.exp))
  ) {
    return null;
  }
  const expiresAt = typeof claims.exp === "number" ? claims.exp * 1000 : undefined;
  if (expiresAt !== undefined && expiresAt <= now) return null;

  // Strict RFC 8707 / RFC 7519 §4.1.3 audience check: `aud` MUST be a string or string[] containing expectedResource.
  if (options.expectedResource) {
    if (typeof claims.aud === "string") {
      if (claims.aud !== options.expectedResource) return null;
    } else if (Array.isArray(claims.aud)) {
      if (
        !claims.aud.every((item): item is string => typeof item === "string") ||
        !claims.aud.includes(options.expectedResource)
      ) {
        return null;
      }
    } else {
      return null;
    }
  }

  // Strict unique subject check: never collapse distinct tenants to a constant fallback string.
  const subject =
    nonEmpty(claims.sub) ??
    nonEmpty(claims.open_id) ??
    nonEmpty(claims.username) ??
    (nonEmpty(claims.client_id) ? `client:${nonEmpty(claims.client_id)}` : undefined);
  if (!subject) return null;

  const scopes =
    typeof claims.scope === "string"
      ? [...new Set(claims.scope.split(/\s+/).filter(Boolean))]
      : undefined;

  return {
    subject,
    token,
    ...(nonEmpty(claims.name) ? { name: nonEmpty(claims.name) } : {}),
    ...(nonEmpty(claims.email) ? { email: nonEmpty(claims.email) } : {}),
    ...(scopes ? { scopes } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
  };
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function assertNotAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new NetworkError({
      subtype: "cancelled",
      message: "Bearer verification cancelled",
      retryable: false,
      cause: signal.reason,
    });
  }
}

function raceCallerSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(
      new NetworkError({
        subtype: "cancelled",
        message: "Bearer verification cancelled",
        retryable: false,
        cause: signal.reason,
      }),
    );
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () =>
      reject(
        new NetworkError({
          subtype: "cancelled",
          message: "Bearer verification cancelled",
          retryable: false,
          cause: signal.reason,
        }),
      );
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (v) => {
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener("abort", onAbort);
        reject(e);
      },
    );
  });
}
