import { expect, it } from "bun:test";
import {
  createHttpCatalog,
  createHttpClient,
  createIntrospectionVerifier,
  OAuth21Client,
  readBoundedResponseBytes,
  type FetchLike,
} from "../../index.js";
import { createJwksCache } from "../../auth/jwks-cache.js";

const baseUrl = "https://gateway.example";
const providers = {
  http: (fetch: FetchLike, timeoutMs: number) =>
    createHttpClient({ baseUrl, fetch, timeoutMs }).get("/test"),
  oauth: (fetch: FetchLike, timeoutMs: number) =>
    new OAuth21Client({ issuer: baseUrl, fetch, timeoutMs }).discover(),
  introspection: (fetch: FetchLike, timeoutMs: number) =>
    createIntrospectionVerifier({ introspectionEndpoint: baseUrl, fetch, timeoutMs })("test"),
  metadata: (fetch: FetchLike, timeoutMs: number) =>
    createJwksCache({ issuer: baseUrl, jwksUri: baseUrl, fetch, timeoutMs }).loadKeys(),
};

// A hung dependency must never make a passing test depend on its own completion.
async function outcome(pending: Promise<unknown>) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const blocked = new Promise<string>((resolve) => {
    timer = setTimeout(() => resolve("blocked"), 500);
  });
  try {
    return await Promise.race([
      pending.then(
        () => "success",
        (error) => error.subtype,
      ),
      blocked,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

for (const [name, run] of Object.entries(providers)) {
  it(
    name + " enforces one deadline through headers and body even if fetch ignores its signal",
    async () => {
      for (const stage of ["body", "headers"]) {
        const gate = Promise.withResolvers<Response>();
        const signals: AbortSignal[] = [];
        let cancelled = 0;
        const pending = run(async (_, init) => {
          signals.push(init!.signal!);
          if (stage === "headers") return gate.promise;
          return new Response(
            new ReadableStream({
              cancel() {
                cancelled++;
              },
            }),
          );
        }, 15);
        try {
          expect(await outcome(pending), stage).toBe("timeout");
          expect(signals.length).toBeGreaterThan(0);
          expect(signals.every((s) => s.aborted)).toBe(true);
          if (stage === "body") expect(cancelled).toBe(signals.length);
        } finally {
          gate.resolve(new Response(null, { status: 502 }));
        }
      }
    },
  );
}

it("cancellation wins during a pending fetch and a late body is released", async () => {
  const controller = new AbortController();
  const gate = Promise.withResolvers<Response>();
  let cancelled = 0;
  const pending = createHttpClient({ baseUrl, fetch: () => gate.promise }).get("/test", {
    signal: controller.signal,
  });
  controller.abort();
  const result = await outcome(pending);
  gate.resolve(
    new Response(
      new ReadableStream({
        cancel() {
          cancelled++;
        },
      }),
    ),
  );
  await Bun.sleep(0);
  expect(result).toBe("cancelled");
  expect(cancelled).toBe(1);
});

it("declared and streamed overflow cannot be held up by asynchronous stream cleanup", async () => {
  for (const scenario of ["declared", "streamed", "aborted"]) {
    const cleanup = Promise.withResolvers<void>();
    let cancellations = 0;
    const response = new Response(
      new ReadableStream({
        start(c) {
          c.enqueue(new Uint8Array(3));
        },
        cancel() {
          cancellations++;
          return cleanup.promise;
        },
      }),
      { headers: scenario === "declared" ? { "content-length": "3" } : {} },
    );
    const signal = scenario === "aborted" ? AbortSignal.abort({ subtype: "stopped" }) : undefined;
    try {
      expect(await outcome(readBoundedResponseBytes(response, 2, signal)), scenario).toBe(
        signal ? "stopped" : "response_too_large",
      );
      expect(cancellations).toBe(1);
    } finally {
      cleanup.resolve();
    }
  }
});

it("only finite whole byte budgets bound the body, with equality allowed", async () => {
  for (const maxResponseBytes of [-1, Infinity, NaN, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    expect(() => createHttpClient({ baseUrl, maxResponseBytes })).toThrow(
      expect.objectContaining({ subtype: "invalid_response_limit" }),
    );
    await expect(
      readBoundedResponseBytes(new Response("a"), maxResponseBytes),
    ).rejects.toMatchObject({ subtype: "invalid_response_limit" });
  }
  for (let limit = 0; limit <= 8; limit++)
    for (let size = 0; size <= 9; size++)
      for (let split = 0; split <= size; split++) {
        const bytes = Uint8Array.from({ length: size }, (_, i) => i);
        const stream = new ReadableStream<Uint8Array>({
          start(c) {
            if (split) c.enqueue(bytes.slice(0, split));
            if (split < size) c.enqueue(bytes.slice(split));
            c.close();
          },
        });
        const pending = readBoundedResponseBytes(new Response(stream), limit);
        if (size <= limit) expect(await pending).toEqual(bytes);
        else
          await expect(pending).rejects.toMatchObject({
            subtype: "response_too_large",
            retryable: false,
          });
      }
});

it("an explicit retry veto survives HTTP classification and suppresses stale catalog reuse", async () => {
  for (const status of [401, 403, 404, 409, 422, 429, 500, 503]) {
    for (const [outer, inner] of [
      [true, false],
      [false, true],
      [false, undefined],
      [undefined, false],
    ] as const) {
      const body = { retryable: outer, error: { retryable: inner } };
      const fetch = async () => Response.json(body, { status });
      const http = createHttpClient({ baseUrl, fetch });
      const failure = { code: status, retryable: false };
      for (const responseType of ["json", "bytes", "text"] as const) {
        await expect(http.get("/test", { responseType })).rejects.toMatchObject(failure);
        const raw = await http.get("/test", { responseType, allowHttpErrors: true });
        const json = JSON.stringify(body);
        expect(raw.data).toEqual(
          responseType === "bytes"
            ? new TextEncoder().encode(json)
            : responseType === "text"
              ? json
              : JSON.parse(json),
        );
      }
      await expect(http.stream({ method: "GET", path: "/test" })).rejects.toMatchObject(failure);
      let calls = 0;
      const catalog = createHttpCatalog({
        baseUrl,
        ttlMs: 0,
        fetch: async () => (++calls === 1 ? Response.json({ version: "1", tools: [] }) : fetch()),
      });
      await catalog.list(null);
      await expect(catalog.list(null)).rejects.toMatchObject({ code: status, retryable: false });
      expect(calls).toBe(2);
    }
  }
});
