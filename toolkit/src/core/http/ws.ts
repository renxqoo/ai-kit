import { ValidationError } from "../errors/index.js";
import { validateTimeoutMs } from "./request.js";
export interface WebSocketProbeOptions {
  url: string;
  protocols?: string | string[];
  headers?: Record<string, string>;
  timeoutMs?: number;
  messages?: readonly string[];
  expectMessages?: number;
  closeAfterMs?: number;
  signal?: AbortSignal;
}
export interface WebSocketReceivedMessage {
  data: string;
  binary: boolean;
  bytes: number;
  receivedAtMs: number;
}
export interface WebSocketProbeResult {
  connected: boolean;
  url: string;
  protocol: string;
  handshakeMs?: number;
  totalMs: number;
  sentCount: number;
  received: WebSocketReceivedMessage[];
  closeCode?: number;
  closeReason?: string;
  error?: string;
}
/**
 * Measure WebSocket handshake latency and record responses and close codes.
 */
export async function probeWebSocket(
  options: WebSocketProbeOptions,
): Promise<WebSocketProbeResult> {
  let parsed: URL;
  try {
    parsed = new URL(options.url);
  } catch {
    throw new ValidationError({
      subtype: "invalid_argument",
      message: `Invalid WebSocket URL "${options.url}"`,
      details: { param: "url" },
    });
  }
  if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") {
    throw new ValidationError({
      subtype: "invalid_argument",
      message: "WebSocket URL must use ws:// or wss:// protocol",
      details: { param: "url" },
    });
  }
  const timeoutMs = options.timeoutMs ?? 10_000;
  validateTimeoutMs(timeoutMs);
  const closeAfterMs = options.closeAfterMs ?? Math.min(timeoutMs, 3_000);
  const expectMessages = options.expectMessages ?? (options.messages?.length ? 1 : 0);
  const startedAt = performance.now();
  const received: WebSocketReceivedMessage[] = [];
  let connected = false;
  let handshakeMs: number;
  let sentCount = 0;
  let closeCode: number;
  let closeReason: string;
  let errorMsg: string | undefined;
  let protocol = "";
  if (options.signal?.aborted) {
    return {
      connected: false,
      url: parsed.href,
      protocol: "",
      totalMs: performance.now() - startedAt,
      sentCount: 0,
      received: [],
      error: "Aborted before connection",
    };
  }
  return await new Promise<WebSocketProbeResult>((resolve) => {
    let settled = false;
    let ws: WebSocket;
    let drainTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(connectTimer);
      if (drainTimer) clearTimeout(drainTimer);
      options.signal?.removeEventListener("abort", onAbort);
      try {
        if (ws && ws.readyState <= WebSocket.OPEN) ws.close(1000, "probe complete");
      } catch {
        // Ignore close errors during teardown.
      }
      resolve({
        connected,
        url: parsed.href,
        protocol,
        ...(handshakeMs !== undefined ? { handshakeMs } : {}),
        totalMs: performance.now() - startedAt,
        sentCount,
        received,
        ...(closeCode !== undefined ? { closeCode } : {}),
        ...(closeReason !== undefined ? { closeReason } : {}),
        ...(errorMsg !== undefined ? { error: errorMsg } : {}),
      });
    };
    const onAbort = () => {
      errorMsg ??= "Probe aborted by caller";
      finish();
    };
    const connectTimer = setTimeout(() => {
      errorMsg ??= `WebSocket ${connected ? "session" : "handshake"} timed out after ${timeoutMs}ms`;
      finish();
    }, timeoutMs);
    options.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const WsCtor = globalThis.WebSocket as unknown as new (
        url: string,
        options?:
          string | string[] | { protocols?: string | string[]; headers: Record<string, string> },
      ) => WebSocket;
      ws = new WsCtor(
        parsed.href,
        options.headers
          ? { protocols: options.protocols, headers: options.headers }
          : options.protocols,
      );
      ws.binaryType = "arraybuffer";
    } catch (err) {
      errorMsg = err instanceof Error ? err.message : String(err);
      finish();
      return;
    }
    ws.addEventListener("open", () => {
      if (settled) return;
      connected = true;
      handshakeMs = performance.now() - startedAt;
      protocol = ws.protocol ?? "";
      for (const msg of options.messages ?? []) {
        ws.send(msg);
        sentCount++;
      }
      if (expectMessages === 0) {
        drainTimer = setTimeout(
          () => {
            try {
              ws.close(1000, "probe complete");
            } catch {
              finish();
            }
          },
          Math.min(closeAfterMs, 250),
        );
      } else {
        drainTimer = setTimeout(() => {
          finish();
        }, closeAfterMs);
      }
    });
    ws.addEventListener("message", (event) => {
      if (settled) return;
      const now = performance.now() - startedAt;
      const payload = event.data;
      if (typeof payload === "string") {
        received.push({
          data: payload,
          binary: false,
          bytes: Buffer.byteLength(payload, "utf8"),
          receivedAtMs: now,
        });
      } else if (payload instanceof ArrayBuffer) {
        const bytes = new Uint8Array(payload);
        received.push({
          data: Buffer.from(bytes).toString("base64"),
          binary: true,
          bytes: bytes.byteLength,
          receivedAtMs: now,
        });
      } else {
        const text = String(payload);
        received.push({
          data: text,
          binary: false,
          bytes: Buffer.byteLength(text, "utf8"),
          receivedAtMs: now,
        });
      }
      if (expectMessages > 0 && received.length >= expectMessages) {
        try {
          ws.close(1000, "probe complete");
        } catch {
          finish();
        }
      }
    });
    ws.addEventListener("error", (event) => {
      const msg = "message" in event ? String(event.message) : undefined;
      errorMsg ??= msg || "WebSocket connection error";
      finish();
    });
    ws.addEventListener("close", (event) => {
      closeCode = event.code;
      closeReason = event.reason;
      finish();
    });
  });
}
