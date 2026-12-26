import type { AuthIdentity } from "../tool/types.js";
import type { AuthResolver } from "./types.js";
import { makeCancelledError, waitWithSignal } from "../store/concurrency.js";

export const MAX_AUTH_BODY_BYTES = 512 * 1024;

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

export function assertNotAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw makeCancelledError("Bearer verification cancelled", signal.reason);
}

export function raceCallerSignal<T>(pending: Promise<T>, signal?: AbortSignal) {
  return waitWithSignal(pending, signal, "Bearer verification cancelled");
}
