import { fetchBounded } from "../http/transport.js";
import { ApiError } from "../errors/index.js";
import { validateTimeoutMs, type FetchLike } from "../http/index.js";
import { isPlainRecord } from "../tool/json.js";
import { assertSafeOAuthUrl } from "./metadata.js";
import { MAX_AUTH_BODY_BYTES } from "./bearer.js";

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

export interface JwkEntry {
  kty: string;
  kid?: string;
  alg?: string;
  use?: string;
  crv?: string;
  key_ops?: string[];
  [key: string]: unknown;
}

interface CachedJwks {
  fetchedAt: number;
  keys: JwkEntry[];
  importedKeys: Map<string, Promise<CryptoKey | null>>;
}

export function createJwksCache(options: JwksVerifierOptions) {
  const jwksUri = assertSafeOAuthUrl(options.jwksUri, "jwksUri");
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const jwksTtlMs = options.jwksCacheTtlMs ?? 300_000;
  const refreshCooldownMs = Math.max(0, options.jwksRefreshCooldownMs ?? 15_000);
  const timeoutMs = options.timeoutMs ?? 10_000;
  validateTimeoutMs(timeoutMs);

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
      const { response: res, bytes } = await fetchBounded(
        fetchImpl,
        jwksUri,
        { method: "GET", headers: { accept: "application/json" } },
        timeoutMs,
        MAX_AUTH_BODY_BYTES,
        { subtype: "jwks_network_error", message: "Failed to fetch JWKS" },
      );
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

  return { loadKeys, getImportedKey };
}
