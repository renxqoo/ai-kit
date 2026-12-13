import { expect, it } from "bun:test";
import { createHttpCatalog, createRuntime, type ToolRuntime } from "@myriosx/toolkit/core";
import { startMockGateway } from "./mock-gateway.js";

async function withOrders(check: (runtime: ToolRuntime) => Promise<void>) {
  const gateway = await startMockGateway();
  try {
    const { accessToken } = await gateway.issueTokenFor("alice");
    const runtime = createRuntime({
      baseUrl: gateway.baseUrl,
      catalog: createHttpCatalog({ baseUrl: gateway.baseUrl }),
      auth: { mode: "local", resolve: async () => ({ subject: "alice", token: accessToken }) },
    });
    await check(runtime);
  } finally {
    await gateway.stop();
  }
}

it("repeated order tool registrations publish one route and notify only on a change", async () => {
  const changes: string[] = [];
  const gateway = await startMockGateway({
    onToolsChanged: (subject) => {
      changes.push(subject);
    },
  });
  try {
    const { accessToken } = await gateway.issueTokenFor("alice");
    const catalog = createHttpCatalog({ baseUrl: gateway.baseUrl });
    const read = () => catalog.list({ subject: "alice", token: accessToken }, { refresh: true });
    for (const name of ["orders.list", "orders.create", "orders.refund"]) {
      changes.length = 0;
      await gateway.setAccountTools("alice", [name, name]);
      const initial = await read();
      expect(initial.tools.map((t) => t.name)).toEqual([name]);
      await gateway.setAccountTools("alice", [name]);
      await gateway.enableToolFor("alice", name);
      expect((await read()).version).toBe(initial.version);
      await gateway.enableToolFor("alice", "docs.get");
      const next = await read();
      expect(next.tools.map((t) => t.name)).toEqual([name, "docs.get"]);
      expect(next.version).not.toBe(initial.version);
      expect(changes).toEqual(["alice", "alice"]);
    }
  } finally {
    await gateway.stop();
  }
});

it("the gateway enforces the published order schema even for a direct HTTP client", async () => {
  const gateway = await startMockGateway();
  try {
    const { accessToken } = await gateway.issueTokenFor("alice");
    const invoke = (tool: string, input: unknown) =>
      fetch(gateway.baseUrl + "/v1/tools/" + tool + "/invoke", {
        method: "POST",
        headers: { authorization: "Bearer " + accessToken, "idempotency-key": "test" },
        body: JSON.stringify({ input }),
      });
    for (const amount of [0, -1, "5", null, undefined]) {
      expect((await invoke("orders.create", { customer: "A", item: "B", amount })).status).toBe(
        400,
      );
    }
    for (const reason of ["", null, 123, undefined]) {
      expect((await invoke("orders.refund", { id: "ord-1001", reason })).status).toBe(400);
    }
    const page = await invoke("orders.list", { status: "paid" });
    expect(await page.json()).toMatchObject({ meta: { count: 2, pagination: { total: 2 } } });
  } finally {
    await gateway.stop();
  }
});

it("raw preview controls never commit an order or consume a key, even when malformed", async () => {
  const gateway = await startMockGateway();
  try {
    const { accessToken } = await gateway.issueTokenFor("alice");
    const input = { customer: "A", item: "B", amount: 5 };
    const create = (controls: object, headers: Record<string, string> = {}) =>
      fetch(gateway.baseUrl + "/v1/tools/orders.create/invoke", {
        method: "POST",
        headers: { authorization: "Bearer " + accessToken, ...headers },
        body: JSON.stringify({ input, ...controls }),
      });
    const key = { "idempotency-key": "preview" };
    expect((await create({})).status).toBe(400);
    for (const controls of [{ _dryRun: true }, { dry_run: true }, { dryRun: "true" }]) {
      expect((await create(controls, key)).status).toBe(400);
    }
    for (const header of ["yes", "1", "typo"]) {
      expect((await create({}, { ...key, "x-dry-run": header })).status).toBe(400);
    }
    for (const [controls, headers] of [
      [{ dryRun: true }, {}],
      [{ dryRun: true }, { ...key, "x-dry-run": "false" }],
      [{ dryRun: false }, { ...key, "x-dry-run": "TRUE" }],
    ] as const) {
      expect(await (await create(controls, headers)).json()).toMatchObject({
        meta: { dryRun: true },
        data: { preview: input },
      });
    }
    const commit = await create({ dryRun: false }, key);
    expect(await commit.json()).toEqual({ data: { ...input, id: "ord-1004", status: "paid" } });
  } finally {
    await gateway.stop();
  }
});

it("orders.list pages partition every filtered result without omissions or duplicates", () =>
  withOrders(async (runtime) => {
    const expected = {
      all: ["ord-1001", "ord-1002", "ord-1003"],
      paid: ["ord-1001", "ord-1002"],
      pending: ["ord-1003"],
      refunded: [],
    };
    for (const [status, ids] of Object.entries(expected)) {
      for (const limit of [1, 2, 3, 50]) {
        const seen: string[] = [];
        let nextToken: string | undefined;
        for (let page = 0; page < Math.max(1, Math.ceil(ids.length / limit)); page++) {
          const result = await runtime.invoke<{ id: string }[]>({
            tool: "orders.list",
            input: { limit, ...(status === "all" ? {} : { status }), nextToken },
          });
          if (!result.ok) throw result.error;
          expect(result.meta?.count).toBe(Math.min(limit, ids.length - seen.length));
          expect(result.meta?.pagination?.total).toBe(ids.length);
          seen.push(...result.data.map((order) => order.id));
          const complete = seen.length === ids.length;
          expect(result.meta?.pagination?.complete).toBe(complete);
          nextToken = result.meta?.pagination?.nextToken;
          expect(Boolean(nextToken)).toBe(!complete);
        }
        expect(seen).toEqual(ids);
      }
    }
    expect(
      await runtime.invoke({ tool: "orders.list", input: { nextToken: "unknown" } }),
    ).toMatchObject({ ok: false, error: { category: "validation" } });
  }));

it("orders.create retries replay the original result even after a refund, without duplicate orders", () =>
  withOrders(async (runtime) => {
    for (const amount of [1, 9.5, 300]) {
      const input = { customer: "Acme", item: "Seat", amount };
      const request = { tool: "orders.create", input, idempotencyKey: "demo-" + amount };
      const preview = await runtime.invoke({ ...request, dryRun: true });
      expect(preview).toMatchObject({ ok: true, data: { preview: input }, meta: { dryRun: true } });
      const created = await runtime.invoke<{ id: string; status: string }>(request);
      if (!created.ok) throw created.error;
      const id = created.data.id;
      expect(created.data.status).toBe("paid");
      for (const refund of [false, true]) {
        if (refund) {
          const result = await runtime.invoke({
            tool: "orders.refund",
            input: { id, reason: "duplicate" },
            confirmed: true,
          });
          expect(result).toMatchObject({ ok: true, data: { order: { id, status: "refunded" } } });
        }
        const replay = await runtime.invoke({
          ...request,
          input: { amount, item: "Seat", customer: "Acme" },
        });
        expect(replay).toMatchObject({
          ok: true,
          data: created.data,
          meta: { idempotentReplay: true },
        });
      }
      for (const change of [{ amount: amount + 1 }, { customer: "Elsewhere" }, { item: "Plan" }]) {
        const conflict = await runtime.invoke({ ...request, input: { ...input, ...change } });
        expect(conflict).toMatchObject({
          ok: false,
          error: { code: 409, subtype: "idempotency_conflict", retryable: false },
        });
      }
    }
    const orders = await runtime.invoke({ tool: "orders.list", input: { status: "refunded" } });
    expect(orders).toMatchObject({ ok: true, meta: { count: 3 } });
    const all = await runtime.invoke({ tool: "orders.list" });
    expect(all).toMatchObject({ ok: true, meta: { count: 6 } });
  }));

it("a refund key binds exactly one order and reason, independently of creation and previews", () =>
  withOrders(async (runtime) => {
    for (const [index, reason] of ["duplicate", "重复", "a:b"].entries()) {
      const idempotencyKey = "same-key-" + index;
      const created = await runtime.invoke<{ id: string }>({
        tool: "orders.create",
        input: { customer: "Acme", item: "Seat", amount: index + 1 },
        idempotencyKey,
      });
      if (!created.ok) throw created.error;
      const { id } = created.data;
      const request = { tool: "orders.refund", confirmed: true, idempotencyKey };
      const input = { id, reason };
      const other = { id: "ord-1001", reason };
      expect(await runtime.invoke({ ...request, input: other, dryRun: true })).toMatchObject({
        ok: true,
        meta: { dryRun: true },
      });
      const replies = await Promise.all(
        [input, { reason, id }].map((input) => runtime.invoke({ ...request, input })),
      );
      for (const reply of replies) {
        expect(reply).toMatchObject({
          ok: true,
          data: { reason, order: { id, status: "refunded" } },
        });
      }
      expect(replies.filter((reply) => reply.ok && reply.meta?.idempotentReplay)).toHaveLength(1);
      for (const changed of [other, { id, reason: reason + "!" }]) {
        expect(await runtime.invoke({ ...request, input: changed })).toMatchObject({
          ok: false,
          error: { code: 409, subtype: "idempotency_conflict", retryable: false },
        });
      }
    }
    const remaining = await runtime.invoke({ tool: "orders.list", input: { status: "paid" } });
    expect(remaining).toMatchObject({ ok: true, data: [{ id: "ord-1001" }, { id: "ord-1002" }] });
  }));

it("only paid orders can be refunded and a rejected request consumes no receipt", () =>
  withOrders(async (runtime) => {
    const refund = (id: string, dryRun: boolean, idempotencyKey?: string) =>
      runtime.invoke({
        tool: "orders.refund",
        input: { id, reason: "duplicate" },
        confirmed: true,
        dryRun,
        idempotencyKey,
      });
    expect((await refund("ord-1001", false)).ok).toBe(true);
    for (const id of ["ord-1001", "ord-1003", "missing"]) {
      for (const dryRun of [true, false]) {
        for (const key of [undefined, "unused"]) {
          expect(await refund(id, dryRun, key)).toMatchObject({
            ok: false,
            error:
              id === "missing"
                ? { code: 404, subtype: "not_found" }
                : { code: 422, subtype: "order_not_paid" },
          });
        }
      }
    }
    expect(await refund("ord-1002", false, "unused")).toMatchObject({
      ok: true,
      data: { order: { id: "ord-1002", status: "refunded" } },
    });
    expect(
      await runtime.invoke({ tool: "orders.list", input: { status: "pending" } }),
    ).toMatchObject({
      ok: true,
      data: [{ id: "ord-1003" }],
    });
  }));
