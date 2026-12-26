import { expect, it, setSystemTime } from "bun:test";
import { createHttpCatalog, createRuntime, defineTool } from "@myriosx/toolkit/core";
import { forAll } from "../../core/__tests__/pbt.js";
import { createHttpMcpHandler } from "../index.js";
import { app, endpoint, post } from "./http-fixture.js";

it("subject notification refreshes every scope of that subject and preserves other subjects", async () => {
  await forAll({ seed: 916, runs: 10 }, async (rng) => {
    let version = "v1";
    const catalog = createHttpCatalog({
      baseUrl: "https://gateway.example",
      fetch: async () => Response.json({ version, tools: [] }),
    });
    const mcp = createHttpMcpHandler({ ...app, runtime: createRuntime({ catalog }) });
    const identities = Array.from({ length: rng.int(2, 7) }, (_, i) => ({
      subject: "alice",
      token: "t",
      scopes: ["scope" + i],
    }));
    const other = { subject: "bob", token: "t", scopes: ["scope0"] };
    try {
      for (const id of [...identities, other]) expect((await catalog.list(id)).version).toBe("v1");
      version = "v2";
      await mcp.notifyToolsChanged(rng.pick(identities));
      for (const id of identities) expect((await catalog.list(id)).version).toBe("v2");
      expect((await catalog.list(other)).version).toBe("v1");
    } finally {
      await mcp.close();
    }
  });
});

for (const enableJsonResponse of [true, false]) {
  it(`busy sessions outlive their idle TTL until the final ${enableJsonResponse ? "JSON" : "SSE"} response`, async () => {
    const init = { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: app };
    await forAll({ runs: 4, seed: 917 }, async (rng) => {
      const ttl = rng.int(500, 5000);
      const gate = Promise.withResolvers<void>();
      const started = Promise.withResolvers<void>();
      const slow = defineTool({
        name: "slow",
        description: "Slow tool",
        async run() {
          started.resolve();
          await gate.promise;
          return { data: { finished: true } };
        },
      });
      const mcp = createHttpMcpHandler({
        ...app,
        runtime: createRuntime({ tools: [slow] }),
        stateful: true,
        maxSessions: 1,
        sessionIdleTtlMs: ttl,
        enableJsonResponse,
      });
      try {
        const first = await post(mcp, "initialize", init);
        await first.text();
        const sid = first.headers.get("mcp-session-id")!;
        const reply = post(mcp, "tools/call", { name: "slow" }, sid, 2).then((r) => r.text());
        await started.promise;
        // Force a sweep via capacity while another call on this same session has already completed.
        await (await post(mcp, "tools/list", {}, sid, 3)).text();
        setSystemTime(Date.now() + 2 * ttl);
        expect((await post(mcp, "initialize", init)).status).toBe(503);
        expect((await post(mcp, "tools/list", {}, sid, 4)).status).toBe(200);
        setSystemTime(Date.now() + 2 * ttl);
        gate.resolve();
        expect(await reply).toContain('"finished":true');
        expect((await post(mcp, "initialize", init)).status).toBe(503);
        const idle = await mcp.fetch(
          new Request(endpoint, {
            headers: { accept: "text/event-stream", "mcp-session-id": sid },
          }),
        );
        expect(idle.status).toBe(200);
        setSystemTime(Date.now() + 2 * ttl);
        expect((await post(mcp, "initialize", init)).status).toBe(200);
        await idle.body?.cancel();
      } finally {
        gate.resolve();
        setSystemTime();
        await mcp.close();
      }
    });
  });
}

it("M1: concurrent initialize bursts only consume available slots and DELETE frees exactly one", async () => {
  const init = { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: app };
  await forAll({ seed: 918, runs: 10 }, async (rng) => {
    const cap = rng.int(1, 5);
    const mcp = createHttpMcpHandler({
      ...app,
      runtime: createRuntime(),
      stateful: true,
      maxSessions: cap,
      enableJsonResponse: true,
    });
    try {
      const responses = await Promise.all(
        Array.from({ length: cap + rng.int(1, 4) }, () => post(mcp, "initialize", init)),
      );
      const sessions = responses.filter((r) => r.ok).map((r) => r.headers.get("mcp-session-id")!);
      expect(sessions.length).toBe(cap);
      expect(new Set(sessions).size).toBe(cap);
      expect(responses.filter((r) => r.status === 503).length).toBe(responses.length - cap);
      const removed = await mcp.fetch(
        new Request(endpoint, {
          method: "DELETE",
          headers: { "mcp-session-id": rng.pick(sessions) },
        }),
      );
      expect(removed.ok).toBe(true);
      expect((await post(mcp, "initialize", init)).status).toBe(200);
      expect((await post(mcp, "initialize", init)).status).toBe(503);
    } finally {
      await mcp.close();
    }
  });
});

it("a catalog change survives every ordering of the first subscription and is scoped to its session", async () => {
  for (const when of ["before", "during", "after"]) {
    const mcp = createHttpMcpHandler({
      ...app,
      stateful: true,
      runtime: createRuntime(),
      enableJsonResponse: true,
    });
    try {
      const init = await post(mcp, "initialize", {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: app,
      });
      const sid = init.headers.get("mcp-session-id")!;
      await init.text();
      await (await post(mcp, "tools/list", {}, sid, 2)).text();
      const subscribe = (accept = "text/event-stream") =>
        mcp.fetch(
          new Request(endpoint, {
            headers: { accept, "mcp-session-id": sid },
          }),
        );
      expect(await mcp.notifyToolsChanged({ subject: "other", token: "" })).toBe(0);
      if (when === "before") {
        for (let i = 0; i < 3; i++) expect(await mcp.notifyToolsChanged(null)).toBe(1);
        // An unsuccessful GET must not consume a queued change.
        expect((await subscribe("application/json")).status).toBe(406);
      }
      const first = subscribe();
      if (when === "during") expect(await mcp.notifyToolsChanged()).toBe(1);
      const response = await first;
      expect(response.status).toBe(200);
      if (when === "after") expect(await mcp.notifyToolsChanged()).toBe(1);
      mcp.closeSubscriptions();
      const stream = await response.text();
      expect(stream.split("notifications/tools/list_changed").length - 1, when).toBe(1);
    } finally {
      await mcp.close();
    }
  }
});

it("cancelling an SSE body queues intervening changes for the next subscription", async () => {
  for (const viaReader of [true, false]) {
    const mcp = createHttpMcpHandler({
      ...app,
      stateful: true,
      enableJsonResponse: true,
      runtime: createRuntime(),
    });
    try {
      const init = await post(mcp, "initialize", {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: app,
      });
      const sid = init.headers.get("mcp-session-id")!;
      await init.text();
      const subscribe = () =>
        mcp.fetch(
          new Request(endpoint, {
            headers: { accept: "text/event-stream", "mcp-session-id": sid },
          }),
        );
      for (const count of [1, 3]) {
        const first = await subscribe();
        expect(first.status).toBe(200);
        if (viaReader) await first.body!.getReader().cancel();
        else await first.body!.cancel();
        for (let i = 0; i < count; i++) expect(await mcp.notifyToolsChanged()).toBe(1);
        const next = await subscribe();
        expect(next.status).toBe(200);
        const reader = next.body!.getReader();
        const event = await Promise.race([reader.read(), Bun.sleep(200)]);
        expect(new TextDecoder().decode(event?.value)).toContain(
          "notifications/tools/list_changed",
        );
        await reader.cancel();
      }
      const last = await subscribe();
      await mcp.notifyToolsChanged();
      mcp.closeSubscriptions();
      expect((await last.text()).split("notifications/tools/list_changed")).toHaveLength(2);
    } finally {
      await mcp.close();
    }
  }
});
