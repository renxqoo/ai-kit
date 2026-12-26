import { ApiError, AuthenticationError, InternalError } from "../errors/index.js";
import type { OAuthTokenResponse, OAuthUserProfile } from "./types.js";

export function defaultMapUserInfo(raw: Record<string, unknown>): OAuthUserProfile {
  const subject = readString(raw.sub) ?? readString(raw.open_id) ?? readString(raw.id) ?? "";
  const name =
    readString(raw.name) ?? readString(raw.preferred_username) ?? readString(raw.nickname);
  const email = readString(raw.email);
  return {
    subject,
    ...(name ? { name } : {}),
    ...(email ? { email } : {}),
    raw,
  };
}

export function parseTokenResponse(body: unknown, endpoint: string): OAuthTokenResponse {
  const obj = expectObject(body, endpoint);
  return {
    access_token: expectString(obj, "access_token", endpoint),
    ...(typeof obj.token_type === "string" ? { token_type: obj.token_type } : {}),
    ...(typeof obj.expires_in === "number" && Number.isFinite(obj.expires_in) && obj.expires_in >= 0
      ? { expires_in: obj.expires_in }
      : {}),
    ...(typeof obj.refresh_token === "string" && obj.refresh_token
      ? { refresh_token: obj.refresh_token }
      : {}),
    ...(typeof obj.scope === "string" ? { scope: obj.scope } : {}),
  };
}

export function classifyTokenEndpointError(res: Response, body: unknown, fallback: string): Error {
  if (res.status === 429 || res.status >= 500) {
    return new ApiError({
      subtype: res.status === 429 ? "rate_limited" : "server_error",
      code: res.status,
      retryable: true,
      message: "OAuth token endpoint temporarily unavailable",
      cause: body,
    });
  }
  const errCode = (body as { error?: unknown } | null)?.error;
  if (
    errCode === "invalid_grant" ||
    errCode === "invalid_client" ||
    errCode === "unauthorized_client"
  ) {
    return new AuthenticationError({
      subtype: errCode,
      code: res.status,
      retryable: false,
      message:
        readString((body as { error_description?: unknown } | null)?.error_description) ??
        `OAuth authentication failed (${errCode})`,
      hint: "Please log in again",
      cause: body,
    });
  }
  return toOAuthFailure(res, body, fallback);
}

export function toOAuthFailure(res: Response, body: unknown, fallback: string): ApiError {
  const obj = body && typeof body === "object" ? (body as Record<string, unknown>) : undefined;
  const desc = readString(obj?.error_description) ?? readString(obj?.error) ?? fallback;
  return new ApiError({
    subtype: res.status >= 500 ? "server_error" : "oauth_error",
    code: res.status,
    retryable: res.status === 429 || res.status >= 500,
    message: desc,
    cause: body,
  });
}

export function expectObject(body: unknown, endpoint: string): Record<string, unknown> {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new InternalError({
      subtype: "contract_violation",
      message: `OAuth ${endpoint} response must be a JSON object`,
      cause: body,
    });
  }
  return body as Record<string, unknown>;
}

export function expectString(obj: Record<string, unknown>, key: string, endpoint: string): string {
  const val = obj[key];
  if (typeof val !== "string" || !val) {
    throw new InternalError({
      subtype: "contract_violation",
      message: `OAuth ${endpoint} response missing string field "${key}"`,
    });
  }
  return val;
}

export function expectNumber(obj: Record<string, unknown>, key: string, endpoint: string): number {
  const val = obj[key];
  if (typeof val !== "number" || !Number.isFinite(val)) {
    throw new InternalError({
      subtype: "contract_violation",
      message: `OAuth ${endpoint} response missing finite number field "${key}"`,
    });
  }
  return val;
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}
