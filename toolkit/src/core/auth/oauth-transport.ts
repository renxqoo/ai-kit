import { fetchBounded } from "../http/transport.js";
import { validateTimeoutMs, type FetchLike } from "../http/index.js";

const MAX_OAUTH_RESPONSE_BYTES = 1024 * 1024;

export function createOAuthTransport(fetchImpl: FetchLike = globalThis.fetch, timeoutMs = 30_000) {
  validateTimeoutMs(timeoutMs);
  /** Executes fetch + bounded body read under ONE unified timeout/cancellation boundary. */
  return async function fetchJson(
    url: string,
    init: RequestInit,
  ): Promise<{ response: Response; body: unknown }> {
    const { response, bytes } = await fetchBounded(
      fetchImpl,
      url,
      init,
      timeoutMs,
      MAX_OAUTH_RESPONSE_BYTES,
      {
        subtype: "connection_error",
        message: "OAuth network error",
      },
    );

    const text = new TextDecoder("utf-8").decode(bytes);
    if (!text) return { response, body: undefined };
    try {
      return { response, body: JSON.parse(text) };
    } catch {
      return { response, body: { raw: text.slice(0, 300) } };
    }
  };
}

export type OAuthTransport = ReturnType<typeof createOAuthTransport>;
