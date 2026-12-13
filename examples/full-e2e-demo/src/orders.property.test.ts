import { expect, it } from "bun:test";
import { createHttpCatalog, createRuntime, type ToolRuntime } from "@ai-kit/core";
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
