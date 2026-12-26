import { isPlainRecord } from "../tool/json.js";
import type { AuthIdentity } from "../tool/types.js";
import { assertSafeOAuthUrl } from "./metadata.js";
import { assertNotAborted, raceCallerSignal, type BearerTokenVerifier } from "./bearer.js";
import { validateClaimsToIdentity } from "./claims.js";
import { createJwksCache, type JwksVerifierOptions, type JwkEntry } from "./jwks-cache.js";

/**
 * Stateless local JWT/JWKS verifier (RS256 & ES256 via Web Crypto `crypto.subtle`, zero deps).
 * Eliminates per-request introspection RTT on high-throughput Remote MCP servers.
 */
export function createJwksBearerVerifier(options: JwksVerifierOptions): BearerTokenVerifier {
  const { loadKeys, getImportedKey } = createJwksCache(options);
  const expectedIssuer = assertSafeOAuthUrl(options.issuer, "issuer").replace(/\/+$/, "");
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
