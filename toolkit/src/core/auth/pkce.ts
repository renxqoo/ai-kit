import { createHash, randomBytes } from "node:crypto";

/** Generate an RFC 7636 PKCE code verifier (43 URL-safe chars from 32 random bytes). */
export function generateCodeVerifier(): string {
  return randomBytes(32).toString("base64url");
}

/** OAuth 2.1 requires S256 PKCE (`plain` is forbidden). */
export function computeCodeChallenge(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

/** Generate a cryptographically random CSRF state parameter. */
export function generateState(): string {
  return randomBytes(24).toString("base64url");
}
