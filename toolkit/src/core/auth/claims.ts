import type { AuthIdentity } from "../tool/types.js";

export function validateClaimsToIdentity(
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
