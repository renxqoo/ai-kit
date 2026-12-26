import type { AuthResolver, AuthResolveContext } from "../auth/types.js";
import { ApiError, AuthenticationError, NetworkError } from "../errors/index.js";
import { makeCancelledError } from "../store/concurrency.js";
import type { AuthIdentity } from "../tool/types.js";

export async function resolveIdentity(
  resolver: AuthResolver | undefined,
  signal: AbortSignal | undefined,
  optional = false,
  context: AuthResolveContext = {},
): Promise<AuthIdentity | null> {
  if (!resolver || resolver.mode === "none") return null;
  try {
    const identity = await resolver.resolve({ ...context, signal });
    if (identity || optional || resolver.required === false) return identity;
  } catch (error) {
    if (optional && !signal?.aborted && isOfflineFallbackError(error)) return null;
    throw error;
  }
  throw new AuthenticationError({
    subtype: "unauthenticated",
    message: "Not authenticated",
    hint: "Log in with OAuth 2.1 credentials and retry",
  });
}

/** One replay budget for a logical operation, including any transient retries. */
export function refreshOnce(
  resolver: AuthResolver | undefined,
  initialIdentity: AuthIdentity | null,
  signal?: AbortSignal,
) {
  const subject = initialIdentity?.subject;
  const sessionId = initialIdentity?.sessionId;
  let used = false;
  return async (error: unknown) => {
    if (
      used ||
      !(error instanceof AuthenticationError) ||
      error.code !== 401 ||
      error.retryable === false ||
      !initialIdentity ||
      !resolver?.refresh
    ) {
      throw error;
    }
    if (signal?.aborted) throw makeCancelledError("Operation cancelled", signal.reason);
    used = true;
    const refreshed = await resolver.refresh(initialIdentity, { signal });
    if (!refreshed) {
      throw new AuthenticationError({
        subtype: "token_expired",
        code: 401,
        message: "Session expired and token refresh failed",
        hint: "Please log in again",
        cause: error,
      });
    }
    if (refreshed.subject !== subject || refreshed.sessionId !== sessionId) {
      throw new AuthenticationError({
        subtype: "identity_changed",
        message: "The active account or session changed during refresh",
        retryable: false,
      });
    }
    return refreshed;
  };
}

export async function withAuthRefresh<T>(
  resolver: AuthResolver | undefined,
  initialIdentity: AuthIdentity | null,
  signal: AbortSignal | undefined,
  operation: (identity: AuthIdentity | null) => Promise<T>,
): Promise<T> {
  const refresh = refreshOnce(resolver, initialIdentity, signal);
  if (signal?.aborted) throw makeCancelledError("Operation cancelled", signal.reason);
  try {
    return await operation(initialIdentity);
  } catch (error) {
    const identity = await refresh(error);
    if (signal?.aborted) throw makeCancelledError("Operation cancelled", signal.reason);
    return operation(identity);
  }
}

export function isOfflineFallbackError(
  error: unknown,
): error is AuthenticationError | NetworkError | ApiError {
  if (error instanceof AuthenticationError) return true;
  if (error instanceof NetworkError)
    return error.subtype !== "cancelled" && error.retryable !== false;
  return error instanceof ApiError && error.retryable === true && (error.code ?? 0) >= 500;
}
