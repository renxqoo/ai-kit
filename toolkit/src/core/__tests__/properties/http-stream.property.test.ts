import { it, expect } from "bun:test";
import {
  createHttpClient,
  parseNdjsonStream,
  parseRetryAfterMs,
  parseSseStream,
  probeWebSocket,
} from "../../http/index.js";

async function* split(bytes: Uint8Array, at: number) {
  yield bytes.slice(0, at);
  yield bytes.slice(at);
}

it("SSE and NDJSON produce the same records across every UTF-8 and CRLF split", async () => {
  const sse = Buffer.from(
    ":ping\r\nid: 4\r\nevent: edit\r\nretry: 10\r\ndata: 你好\r\ndata: again\r\n\r\ndata: end",
  );
  for (let i = 0; i <= sse.length; i++) {
    const records = await Array.fromAsync(parseSseStream(split(sse, i), { clock: () => 42 }));
    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({
      id: "4",
      event: "edit",
      retry: 10,
      data: "你好\nagain",
      receivedAtMs: 42,
    });
    expect(records[1]).toMatchObject({ id: "4", data: "end" });
  }
  const data = Buffer.from('{"a":"🍉"}\r\n\ninvalid\n42');
  for (let i = 0; i <= data.length; i++) {
    let bad = 0;
    const rows = await Array.fromAsync(
      parseNdjsonStream(split(data, i), {
        onMalformed: () => {
          bad++;
        },
      }),
    );
    expect(rows.map((r) => r.data)).toEqual([{ a: "🍉" }, undefined, 42]);
    expect(rows[1]?.parseError).toBeTruthy();
    expect(bad).toBe(1);
  }
});

it("streaming shares request hooks and closes bodies on early return or limits", async () => {
  for (const reason of ["return", "bytes", "events", "idle", "cancel"]) {
    let closed = 0;
    const abort = new AbortController();
    const client = createHttpClient({
      baseUrl: "https://example.test",
      defaultHeaders: { "X-Static": "fixed" },
      beforeRequest: (req) => ({ ...req, headers: { "X-Session": "active" } }),
      fetch: async (url, init) => {
        expect(String(url)).toBe("https://example.test/feed?a=b");
        const headers = new Headers(init?.headers);
        expect(headers.get("x-static")).toBe("fixed");
        expect(headers.get("x-session")).toBe("active");
        return new Response(
          new ReadableStream({
            start(controller) {
              if (reason !== "idle" && reason !== "cancel")
                controller.enqueue(Buffer.from("data: hi\n\ndata: stop\n\n"));
            },
            cancel() {
              closed++;
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      },
    });
    const stream = await client.stream({
      method: "GET",
      path: "/feed",
      query: { a: "b" },
      maxBytes: reason === "bytes" ? 1 : 512,
      maxEvents: 1,
      idleTimeoutMs: reason === "idle" ? 20 : 1000,
      signal: abort.signal,
    });
    if (reason === "return") {
      for await (const event of stream.sse()) {
        expect(event.data).toBe("hi");
        break;
      }
      expect(stream.timing.eventsRead).toBe(1);
    } else {
      const reading = Array.fromAsync(stream.sse());
      if (reason === "cancel") abort.abort();
      const subtype = {
        bytes: "response_too_large",
        events: "stream_event_limit",
        idle: "stream_idle_timeout",
        cancel: "cancelled",
      }[reason];
      await expect(reading).rejects.toMatchObject({ subtype });
    }
    await stream.close();
    expect(closed).toBe(1);
    expect(stream.timing.totalMs).toBeDefined();
  }
});

it("connection deadlines end at headers, HTTP errors and Retry-After stay consistent", async () => {
  const client = createHttpClient({
    baseUrl: "https://example.test",
    fetch: async (url, init) => {
      if (String(url).endsWith("/error"))
        return Response.json({ message: "slow down" }, { status: 429 });
      return new Response(
        new ReadableStream({
          start(controller) {
            init?.signal?.addEventListener("abort", () =>
              controller.error(new Error("late connection timeout")),
            );
            setTimeout(() => {
              if (controller.desiredSize !== null) {
                controller.enqueue(Buffer.from('{"a":1}\n'));
                controller.close();
              }
            }, 75);
          },
        }),
      );
    },
  });
  const res = await client.stream({
    method: "GET",
    path: "/stream",
    timeoutMs: 20,
    idleTimeoutMs: 500,
  });
  expect((await Array.fromAsync(res.ndjson()))[0]?.data).toEqual({ a: 1 });
  await expect(client.stream({ method: "GET", path: "/error" })).rejects.toMatchObject({
    subtype: "rate_limited",
    message: "slow down",
  });
  expect(parseRetryAfterMs("2")).toBe(2000);
  expect(parseRetryAfterMs("Thu, 01 Jan 1970 00:00:03 GMT", 1000)).toBe(2000);
  expect(parseRetryAfterMs("bad")).toBeUndefined();
});

it("a local WebSocket exchanges a message and respects cancellation", async () => {
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req, server) {
      if (req.headers.get("x-test") === "local" && server.upgrade(req)) return;
      return new Response("invalid", { status: 400 });
    },
    websocket: {
      message(ws, message) {
        ws.send(message);
      },
    },
  });
  try {
    const url = server.url.href.replace(/^http/, "ws");
    const result = await probeWebSocket({
      url,
      headers: { "X-Test": "local" },
      messages: ["hello"],
      timeoutMs: 1500,
    });
    expect(result).toMatchObject({
      connected: true,
      sentCount: 1,
      received: [{ data: "hello", binary: false, bytes: 5 }],
    });
    expect((await probeWebSocket({ url, signal: AbortSignal.abort() })).connected).toBe(false);
  } finally {
    await server.stop(true);
  }
});
