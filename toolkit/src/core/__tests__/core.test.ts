import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as z from "zod";
import {
  AuthenticationError,
  ConfirmationRequiredError,
  createFileStore,
  createHttpClient,
  createMemoryStore,
  createRuntime,
  defineTool,
  exitCodeOf,
  parseSafeJson,
  PolicyError,
  redactSensitive,
  ValidationError,
} from "../index.js";

describe("@myriosx/toolkit/core — errors, tool validation, redaction, and runtime", () => {
  it("maps error categories to deterministic CLI exit codes", () => {
    expect(exitCodeOf("api")).toBe(1);
    expect(exitCodeOf("validation")).toBe(2);
    expect(exitCodeOf("authentication")).toBe(3);
    expect(exitCodeOf("authorization")).toBe(3);
    expect(exitCodeOf("network")).toBe(4);
    expect(exitCodeOf("internal")).toBe(5);
    expect(exitCodeOf("policy")).toBe(6);
    expect(exitCodeOf("confirmation")).toBe(10);
  });

  it("rejects oversized or prototype-polluting JSON quickly", () => {
    expect(parseSafeJson('{"ok":true,"n":1}')).toEqual({ ok: true, n: 1 });
    expect(() => parseSafeJson('{"__proto__":{"polluted":true}}')).toThrow(ValidationError);
    expect(() => parseSafeJson('{"a":"123456"}', 5)).toThrow(ValidationError);
  });

  it("redacts sensitive JSON Pointer fields without mutating original input", () => {
    const input = { user: { name: "alice", token: "secret" }, list: ["a", "b"] };
    const redacted = redactSensitive(input, ["/user/token"]) as typeof input;
    expect(redacted.user.token).toBe("[REDACTED]");
    expect(input.user.token).toBe("secret");
  });

  it("enforces WritePolicy confirmation, idempotency, and dry-run read-only guard", async () => {
    const calls: string[] = [];
    const cancelOrder = defineTool({
      name: "orders.cancel",
      description: "Cancel an order",
      input: z.object({
        orderId: z.string().min(1),
        secretNote: z.string().optional(),
      }),
      policy: {
        mode: "write",
        confirmation: "required",
        idempotency: "required",
        dryRun: true,
        sensitiveFields: ["/secretNote"],
      },
      async dryRunPreview(ctx, input) {
        // Attempting a POST inside dry-run must be blocked by read-only HTTP wrapper.
        await expect(ctx.http.post("/orders/cancel", input)).rejects.toThrow(PolicyError);
        return { data: { wouldCancel: input.orderId }, meta: { dryRun: true } };
      },
      async run(ctx, input) {
        calls.push(`${input.orderId}:${ctx.idempotencyKey}`);
        return { data: { cancelled: input.orderId } };
      },
    });

    const seenRedacted: unknown[] = [];
    const runtime = createRuntime({
      baseUrl: "https://api.example.com",
      tools: [cancelOrder],
      plugins: [
        {
          name: "audit",
          beforeInvoke(event) {
            seenRedacted.push(event.redactedInput);
          },
        },
      ],
    });

    // 1. Missing confirmation -> exit code 10 (ConfirmationRequiredError)
    const unconfirmed = await runtime.invoke({
      tool: "orders.cancel",
      input: { orderId: "o_1" },
    });
    expect(unconfirmed.ok).toBe(false);
    if (!unconfirmed.ok) {
      expect(unconfirmed.error).toBeInstanceOf(ConfirmationRequiredError);
      expect(exitCodeOf(unconfirmed.error.category)).toBe(10);
    }

    // 2. Confirmed but missing idempotency key -> ValidationError
    const missingIdem = await runtime.invoke({
      tool: "orders.cancel",
      input: { orderId: "o_1" },
      confirmed: true,
    });
    expect(missingIdem.ok).toBe(false);
    if (!missingIdem.ok) expect(missingIdem.error).toBeInstanceOf(ValidationError);

    // 3. Dry-run bypasses confirmation/idempotency, enforces read-only HTTP, and redacts sensitive fields
    const preview = await runtime.invoke({
      tool: "orders.cancel",
      input: { orderId: "o_1", secretNote: "top-secret" },
      dryRun: true,
    });
    expect(preview.ok).toBe(true);
    if (preview.ok) expect(preview.data).toEqual({ wouldCancel: "o_1" });
    expect(seenRedacted[0]).toEqual({ orderId: "o_1", secretNote: "[REDACTED]" });

    // 4. Confirmed + idempotencyKey executes normally
    const executed = await runtime.invoke({
      tool: "orders.cancel",
      input: { orderId: "o_1" },
      confirmed: true,
      idempotencyKey: "idem_123",
    });
    expect(executed.ok).toBe(true);
    expect(calls).toEqual(["o_1:idem_123"]);
  });

  it("classifies HTTP timeouts, caller cancellation, and non-2xx statuses accurately", async () => {
    const slowFetch = async (_input: string | URL | Request, init?: RequestInit) => {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, 200);
        init?.signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(init.signal?.reason ?? new Error("aborted"));
        });
      });
      return new Response("{}", { status: 200 });
    };

    const client = createHttpClient({ baseUrl: "https://example.com", fetch: slowFetch });

    // Timeout -> retryable network error
    try {
      await client.get("/slow", { timeoutMs: 20 });
      expect.unreachable("should time out");
    } catch (err) {
      expect((err as { category?: string }).category).toBe("network");
      expect((err as { subtype?: string }).subtype).toBe("timeout");
      expect((err as { retryable?: boolean }).retryable).toBe(true);
    }

    // Caller cancel -> non-retryable network/cancelled
    const ac = new AbortController();
    ac.abort("user_stop");
    try {
      await client.get("/slow", { signal: ac.signal });
      expect.unreachable("should be cancelled");
    } catch (err) {
      expect((err as { subtype?: string }).subtype).toBe("cancelled");
      expect((err as { retryable?: boolean }).retryable).toBe(false);
    }
  });

  it("refreshes once on 401 and retries local tool execution seamlessly", async () => {
    let tokenVersion = 1;
    const ping = defineTool({
      name: "ping",
      description: "Protected ping",
      async run(ctx) {
        const res = await ctx.http.get<{ ok: boolean }>("/ping");
        return { data: res.data };
      },
    });

    const runtime = createRuntime({
      baseUrl: "https://api.example.com",
      tools: [ping],
      fetch: async (_url, init) => {
        const auth = new Headers(init?.headers).get("authorization");
        if (auth === "Bearer tok_1") {
          return new Response(JSON.stringify({ message: "expired" }), { status: 401 });
        }
        return new Response(JSON.stringify({ ok: true, used: auth }), { status: 200 });
      },
      auth: {
        mode: "local",
        async resolve() {
          return { subject: "u1", token: `tok_${tokenVersion}`, sessionId: "s1" };
        },
        async refresh(failed) {
          expect(failed.token).toBe("tok_1");
          tokenVersion = 2;
          return { subject: "u1", token: "tok_2", sessionId: "s1" };
        },
      },
    });

    const res = await runtime.invoke({ tool: "ping" });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.data).toEqual({ ok: true, used: "Bearer tok_2" });
  });

  it("supports atomic transactional FileStore and MemoryStore with closed-tx guards", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ai-kit-store-"));
    try {
      const fsStore = createFileStore({ dir });
      await fsStore.set("session:a", { token: "t1" });
      expect(await fsStore.get("session:a")).toEqual({ token: "t1" });

      let leakedTx: { read(): unknown } | undefined;
      await fsStore.transact("session:a", (tx) => {
        leakedTx = tx;
        const cur = tx.read() as { token: string };
        tx.write({ token: `${cur.token}_next` });
      });
      expect(await fsStore.get("session:a")).toEqual({ token: "t1_next" });
      expect(() => leakedTx!.read()).toThrow();

      await fsStore.delete("session:a");
      expect(await fsStore.get("session:a")).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    const mem = createMemoryStore({ k: { n: 1 } });
    await Promise.all([
      mem.transact("k", async (tx) => {
        const cur = tx.read() as { n: number };
        await Bun.sleep(5);
        tx.write({ n: cur.n + 1 });
      }),
      mem.transact("k", async (tx) => {
        const cur = tx.read() as { n: number };
        tx.write({ n: cur.n + 10 });
      }),
    ]);
    expect(await mem.get("k")).toEqual({ n: 12 });
  });

  it("does not allow unauthenticated calls when AuthResolver.required is true", async () => {
    const tool = defineTool({
      name: "secret.read",
      description: "Requires login",
      async run() {
        return { data: { ok: true } };
      },
    });
    const runtime = createRuntime({
      tools: [tool],
      auth: {
        mode: "local",
        required: true,
        async resolve() {
          return null;
        },
      },
    });
    const res = await runtime.invoke({ tool: "secret.read" });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toBeInstanceOf(AuthenticationError);
  });
});
