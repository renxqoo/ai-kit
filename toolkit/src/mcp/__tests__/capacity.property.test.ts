import { it, expect } from "bun:test";
import { createRuntime, defineTool } from "../../index.js";
import { createHttpMcpHandler } from "../index.js";
import { app, post, endpoint } from "./http-fixture.js";

it("limits are validated before accepting requests or creating timers", () => {
  for (const key of ["maxRequestBytes", "maxConcurrentRequests", "maxSessions", "sessionIdleTtlMs"])
    for (const value of [-1, 0, NaN, Infinity, 2.5])
      expect(() =>
        createHttpMcpHandler({ ...app, stateful: true, runtime: createRuntime(), [key]: value }),
      ).toThrow();
});

it("the default HTTP handler admits 256 simultaneous POSTs and releases their slots", async () => {
  const mcp = createHttpMcpHandler({ ...app, runtime: createRuntime() });
  try {
    const send = () => post(mcp, "tools/list");
    const responses = await Promise.all(Array.from({ length: 257 }, send));
    expect(responses.filter((r) => r.status === 200)).toHaveLength(256);
    expect(responses.at(-1)?.status).toBe(503);
    expect(responses.at(-1)?.headers.get("retry-after")).toBe("1");
    expect((await send()).status).toBe(200);
  } finally {
    await mcp.close();
  }
});

const init = { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: app };
for (const stateful of [false, true]) {
  it(
    "oversized MCP envelopes cannot dispatch or occupy capacity, stateful=" + stateful,
    async () => {
      const mcp = createHttpMcpHandler({
        ...app,
        runtime: createRuntime(),
        stateful,
        maxRequestBytes: 256,
        maxConcurrentRequests: 1,
        maxSessions: 1,
      });
      try {
        for (const length of [undefined, "9999"]) {
          const response = await mcp.fetch(
            new Request(endpoint, {
              method: "POST",
              headers: {
                accept: "application/json, text/event-stream",
                "content-type": "application/json",
                ...(length ? { "content-length": length } : {}),
              },
              body: new Blob(["汉".repeat(100)]).stream(),
            }),
          );
          expect(response.status).toBe(413);
          await response.text();
        }
        const result = await post(mcp, "initialize", init);
        expect(result.status).toBe(200);
        await result.text();
      } finally {
        await mcp.close();
      }
    },
  );
  for (const enableJsonResponse of [true, false]) {
    it(
      "MCP POST capacity covers auth to response completion, stateful=" +
        stateful +
        " JSON=" +
        enableJsonResponse,
      async () => {
        const started = Promise.withResolvers<void>();
        const gate = Promise.withResolvers<void>();
        const slow = defineTool({
          name: "wait",
          async run() {
            started.resolve();
            await gate.promise;
            return { data: { done: true } };
          },
        });
        const mcp = createHttpMcpHandler({
          ...app,
          stateful,
          enableJsonResponse,
          maxConcurrentRequests: 1,
          runtime: createRuntime({ tools: [slow] }),
        });
        try {
          const first = await post(mcp, "initialize", init);
          await first.text();
          const sid = first.headers.get("mcp-session-id") ?? undefined;
          const work = post(mcp, "tools/call", { name: "wait", arguments: {} }, sid, 2).then((r) =>
            r.text(),
          );
          await started.promise;
          const excess = await post(mcp, "tools/list", {}, sid, 3);
          expect(excess.status).toBe(503);
          expect(excess.headers.get("retry-after")).toBe("1");
          expect((await mcp.fetch(new Request(new URL("/healthz", endpoint).href))).status).toBe(
            200,
          );
          gate.resolve();
          expect(await work).toContain('"done":true');

          const recovered = await post(mcp, "tools/list", {}, sid, 4);
          expect(recovered.status).toBe(200);
          await recovered.text();
        } finally {
          gate.resolve();
          await mcp.close();
        }
      },
    );
  }
}

for (const stateful of [false, true])
  for (const enableJsonResponse of [false, true]) {
    it(
      "client cancellation frees the HTTP slot and reaches only this invocation, stateful=" +
        stateful +
        " JSON=" +
        enableJsonResponse,
      async () => {
        const started = Promise.withResolvers<void>();
        const stopped = Promise.withResolvers<void>();
        const tool = defineTool({
          name: "slow",
          async run(ctx) {
            started.resolve();
            await new Promise<void>((resolve) =>
              ctx.signal!.addEventListener("abort", () => resolve(), { once: true }),
            );
            stopped.resolve();
            return { data: null };
          },
        });
        const mcp = createHttpMcpHandler({
          ...app,
          stateful,
          enableJsonResponse,
          maxConcurrentRequests: 1,
          runtime: createRuntime({ tools: [tool] }),
        });
        const disconnect = new AbortController();
        try {
          const first = await post(mcp, "initialize", init);
          await first.text();
          const sid = first.headers.get("mcp-session-id") ?? undefined;
          const pending = mcp.fetch(
            new Request(endpoint, {
              method: "POST",
              signal: disconnect.signal,
              headers: {
                accept: "application/json, text/event-stream",
                "content-type": "application/json",
                ...(sid ? { "mcp-session-id": sid } : {}),
              },
              body: JSON.stringify({
                jsonrpc: "2.0",
                id: 2,
                method: "tools/call",
                params: { name: "slow", arguments: {} },
              }),
            }),
          );
          await started.promise;
          if (enableJsonResponse) {
            disconnect.abort();
            expect((await pending).status).toBe(499);
          } else {
            const response = await pending;
            await response.body!.cancel();
          }
          await stopped.promise;
          await Bun.sleep(0);
          const recovered = await post(mcp, "tools/list", {}, sid, 3);
          expect(recovered.status).toBe(200);
          await recovered.text();
        } finally {
          disconnect.abort();
          await mcp.close();
        }
      },
      2000,
    );
  }
