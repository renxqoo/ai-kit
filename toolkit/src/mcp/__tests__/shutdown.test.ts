import { expect, it } from "bun:test";
import { createRuntime, defineTool } from "@myriosx/toolkit/core";
import { createHttpMcpHandler } from "../index.js";

import { app, endpoint, post } from "./http-fixture.js";

it.each([false, true])(
  "close rejects new requests and calls waiting for dispatch (stateful=%s)",
  async (stateful) => {
    let calls = 0;
    const runtime = createRuntime({
      tools: [
        defineTool({
          name: "read",
          run() {
            calls++;
            return { data: null };
          },
        }),
      ],
    });
    const mcp = createHttpMcpHandler({
      runtime,
      stateful,
      enableJsonResponse: true,
      name: "test",
      version: "1",
    });
    const send = () => post(mcp, "tools/call", { name: "read", arguments: {} });
    const inflight = send();
    await Promise.all([mcp.close(), mcp.close()]);
    for (const response of [await inflight, await send()]) {
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({
        ok: false,
        error: { subtype: "server_shutting_down", retryable: true },
      });
    }
    expect(calls).toBe(0);
    expect(await mcp.notifyToolsChanged()).toBe(0);
  },
);

it.each([true, false])(
  "shutdown interrupts pending authentication (stateful=%s)",
  async (stateful) => {
    const started = Promise.withResolvers<AbortSignal | undefined>();
    const gate = Promise.withResolvers<null>();
    const mcp = createHttpMcpHandler({
      ...app,
      runtime: createRuntime(),
      stateful,
      oauth: {
        resource: "https://example.com/mcp",
        authorizationServers: ["https://auth.example.com"],
        verifyBearer: (_, signal) => {
          started.resolve(signal);
          return gate.promise;
        },
      },
    });
    const pending = mcp.fetch(
      new Request(endpoint, {
        method: "POST",
        headers: { authorization: "Bearer test" },
      }),
    );
    try {
      const signal = await started.promise;
      await mcp.close();
      expect(signal?.aborted).toBe(true);
      const response = await Promise.race([pending, Bun.sleep(200)]);
      expect(response?.status).toBe(503);
      expect(await response?.json()).toMatchObject({ error: { subtype: "server_shutting_down" } });
    } finally {
      gate.resolve(null);
      await mcp.close();
    }
  },
);

it.each(["shutdown", "delete", "stateless"])(
  "settles an active JSON request on %s",
  async (mode) => {
    const started = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const slow = defineTool({
      name: "slow",
      async run() {
        started.resolve();
        await gate.promise;
        return { data: { finished: true } };
      },
    });
    const mcp = createHttpMcpHandler({
      ...app,
      stateful: mode !== "stateless",
      enableJsonResponse: true,
      runtime: createRuntime({ tools: [slow] }),
    });
    try {
      let sid: string | undefined;
      if (mode !== "stateless") {
        const initial = await post(mcp, "initialize", {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: app,
        });
        sid = initial.headers.get("mcp-session-id")!;
        expect(sid).toBeTruthy();
        await initial.text();
      }
      const pending = post(mcp, "tools/call", { name: "slow" }, sid, 2);
      await started.promise;
      if (mode === "delete") {
        const deleted = await mcp.fetch(
          new Request(endpoint, { method: "DELETE", headers: { "mcp-session-id": sid! } }),
        );
        expect(deleted.ok).toBe(true);
      } else {
        await mcp.close();
      }
      if (mode === "stateless") {
        gate.resolve();
        const response = await pending;
        expect(response.status).toBe(200);
        expect(await response.text()).toContain('"finished":true');
        return;
      }
      const response = await Promise.race([pending, Bun.sleep(200)]);
      expect(response?.status).toBe(503);
      expect(await response?.json()).toMatchObject({
        error: {
          subtype: mode === "shutdown" ? "server_shutting_down" : "session_closed",
          retryable: false,
        },
      });
    } finally {
      gate.resolve();
      await mcp.close();
    }
  },
);

it("subscription drain covers every GET ordering and leaves POSTs live", async () => {
  for (const when of ["established", "dispatching", "late"]) {
    const mcp = createHttpMcpHandler({
      ...app,
      runtime: createRuntime(),
      stateful: true,
      enableJsonResponse: true,
    });
    try {
      const initial = await post(mcp, "initialize", {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: app,
      });
      const sid = initial.headers.get("mcp-session-id")!;
      await initial.text();
      const subscribe = () =>
        mcp.fetch(
          new Request(endpoint, {
            headers: { accept: "text/event-stream", "mcp-session-id": sid },
          }),
        );
      if (when === "late") mcp.closeSubscriptions();
      const first = subscribe();
      if (when === "established") await first;
      mcp.closeSubscriptions();
      const response = await first;
      if (when === "established") {
        expect(response.status).toBe(200);
        expect(await Promise.race([response.text(), Bun.sleep(200)])).toBe("");
      } else {
        expect(response.status).toBe(503);
      }
      expect((await subscribe()).status).toBe(503);
      const result = await post(mcp, "tools/list", {}, sid, 2);
      expect(await result.json()).toMatchObject({ result: { tools: [] } });
    } finally {
      await mcp.close();
    }
  }
});
