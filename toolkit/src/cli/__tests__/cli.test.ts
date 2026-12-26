import { describe, expect, it } from "bun:test";
import {
  ApiError,
  createMemoryStore,
  createOAuth21Manager,
  createRuntime,
  defineTool,
  type CatalogProvider,
} from "@myriosx/toolkit/core";
import * as z from "zod";
import { createCli, matchToolRoute, type CliIo } from "../index.js";

function createTestIo(opts?: { tty?: boolean; stdin?: string }): CliIo & {
  out: string;
  err: string;
} {
  let out = "";
  let err = "";
  return {
    get out() {
      return out;
    },
    get err() {
      return err;
    },
    stdout: {
      isTTY: opts?.tty ?? false,
      write(chunk: string) {
        out += chunk;
      },
    },
    stderr: {
      isTTY: opts?.tty ?? false,
      write(chunk: string) {
        err += chunk;
      },
    },
    stdin: {
      isTTY: opts?.stdin === undefined,
      async readAll() {
        return opts?.stdin ?? "";
      },
    },
  };
}

describe("@myriosx/toolkit/cli", () => {
  const listOrders = defineTool({
    name: "orders.items.list",
    description: "List order line items (3-level route)",
    input: z.object({
      orderId: z.string().min(1),
      limit: z.coerce.number().int().min(1).default(10),
    }),
    positionalArgs: ["orderId"],
    policy: { mode: "read" },
    async run(_ctx, input) {
      return { data: [{ orderId: input.orderId, limit: input.limit }] };
    },
  });

  const deleteOrder = defineTool({
    name: "orders.delete",
    description: "Delete an order",
    input: z.object({ id: z.string().min(1) }),
    policy: { mode: "write", confirmation: "required", dryRun: true },
    async run(_ctx, input) {
      return { data: { deleted: input.id } };
    },
  });

  const runtime = createRuntime({ tools: [listOrders, deleteOrder] });
  const cli = createCli({ name: "acme", version: "1.2.3", description: "Acme CLI", runtime });

  it.each([true, false])(
    "keeps the original API exit code for unreadable details (tty=%s)",
    async (tty) => {
      const app = createCli({
        name: "demo",
        tools: [
          defineTool({
            name: "find",
            run() {
              throw new ApiError({
                subtype: "missing",
                code: 404,
                message: "Not found",
                details: tty
                  ? {
                      get taskId() {
                        throw new Error("detail unavailable");
                      },
                    }
                  : { id: 42n },
              });
            },
          }),
        ],
      });
      const io = createTestIo({ tty });
      expect(await app.execute(["find"], io)).toBe(1);
      expect(io.out).toBe("");
      if (tty) {
        expect(io.err).toBe("Error [api/missing]: Not found\n");
        return;
      }
      expect(JSON.parse(io.err)).toEqual({
        ok: false,
        error: { type: "api", subtype: "missing", code: 404, message: "Not found" },
      });
    },
  );

  it("preserves dotted and longest routes with long positional tails", () => {
    const parent = { ...listOrders.descriptor, name: "orders" };
    const items = { ...listOrders.descriptor, name: "orders.items" };
    const tools = [parent, items, listOrders.descriptor];
    const tail = Array.from({ length: 4000 }, (_, i) => String(i));
    expect(matchToolRoute(["orders", "items", "list", ...tail], tools)).toEqual({
      tool: listOrders.descriptor,
      remaining: tail,
    });
    expect(matchToolRoute(["orders.items", "list"], tools)).toEqual({
      tool: items,
      remaining: ["list"],
    });
    expect(matchToolRoute(["--tool", "orders", "items"], tools)).toEqual({
      tool: parent,
      remaining: ["items"],
    });
  });

  it("reports the runtime contract error for non-serializable results in both output modes", async () => {
    const app = createCli({
      name: "demo",
      tools: [defineTool({ name: "read", run: () => ({ data: { id: 123n } }) })],
    });
    for (const tty of [false, true]) {
      const io = createTestIo({ tty });
      expect(await app.execute(["read"], io)).toBe(5);
      expect(io.out).toBe("");
      if (tty) expect(io.err).toContain("internal/contract_violation");
      else
        expect(JSON.parse(io.err)).toMatchObject({
          ok: false,
          error: { type: "internal", subtype: "contract_violation", retryable: false },
        });
    }
  });

  it("renders version, help, tools list, and describe with trailing newlines", async () => {
    const io1 = createTestIo();
    expect(await cli.execute(["--version"], io1)).toBe(0);
    expect(io1.out).toBe("acme/1.2.3\n");

    const io2 = createTestIo();
    expect(await cli.execute(["tools", "--json"], io2)).toBe(0);
    expect(io2.out.endsWith("\n")).toBe(true);
    const parsed = JSON.parse(io2.out) as { ok: boolean; data: Array<{ name: string }> };
    expect(parsed.ok).toBe(true);
    expect(parsed.data.map((d) => d.name)).toEqual(["orders.items.list", "orders.delete"]);

    const io3 = createTestIo();
    expect(await cli.execute(["describe", "orders.delete", "--json"], io3)).toBe(0);
    const desc = JSON.parse(io3.out) as { data: { name: string; policy: { mode: string } } };
    expect(desc.data.name).toBe("orders.delete");
    expect(desc.data.policy.mode).toBe("write");
  });

  it("supports arbitrary-depth routes via both space syntax and dot syntax, plus JSON input and stdin", async () => {
    // Space syntax + positional + flag
    const io1 = createTestIo();
    expect(await cli.execute(["orders", "items", "list", "ord_9", "--limit", "5"], io1)).toBe(0);
    expect(JSON.parse(io1.out).data).toEqual([{ orderId: "ord_9", limit: 5 }]);

    // Dot syntax + --input JSON
    const io2 = createTestIo();
    expect(
      await cli.execute(["orders.items.list", "--input", '{"orderId":"ord_7","limit":3}'], io2),
    ).toBe(0);
    expect(JSON.parse(io2.out).data).toEqual([{ orderId: "ord_7", limit: 3 }]);

    // Piped JSON on stdin
    const io3 = createTestIo({ stdin: '{"orderId":"ord_stdin"}' });
    expect(await cli.execute(["orders.items.list"], io3)).toBe(0);
    expect(JSON.parse(io3.out).data).toEqual([{ orderId: "ord_stdin", limit: 10 }]);
  });

  it("enforces exit code 10 for unconfirmed writes, supports --dry-run and --yes/-y", async () => {
    const io1 = createTestIo();
    expect(await cli.execute(["orders", "delete", "--id", "o_1"], io1)).toBe(10);
    expect(io1.out).toBe("");
    expect(io1.err.endsWith("\n")).toBe(true);
    expect(JSON.parse(io1.err).error.type).toBe("confirmation");

    const io2 = createTestIo();
    expect(await cli.execute(["orders", "delete", "--id", "o_1", "--dry-run"], io2)).toBe(0);
    expect(JSON.parse(io2.out).meta.dryRun).toBe(true);

    const io3 = createTestIo();
    expect(await cli.execute(["orders", "delete", "--id", "o_1", "-y"], io3)).toBe(0);
    expect(JSON.parse(io3.out).data).toEqual({ deleted: "o_1" });
  });

  it("renders human-friendly table in TTY mode unless --json is passed", async () => {
    const io = createTestIo({ tty: true });
    expect(await cli.execute(["tools"], io)).toBe(0);
    expect(io.out).toContain("orders.items.list");
    expect(io.out).toContain("----");
  });

  it("keeps human output readable when a result has no table columns", async () => {
    for (const data of [[{}, {}], [1, "two"], { total: 2 }]) {
      const app = createCli({
        name: "example",
        tools: [defineTool({ name: "show", run: () => ({ data }) })],
      });
      const io = createTestIo({ tty: true });
      expect(await app.execute(["show"], io)).toBe(0);
      expect(io.out).toBe(JSON.stringify(data, null, 2) + "\n");
    }
  });

  it("lists dynamic server tools in root `--help`, supports group help (`orders --help`), truncates large catalogs, and degrades gracefully offline/unauthenticated", async () => {
    const remoteCatalog: CatalogProvider = {
      async list() {
        return {
          version: "v1",
          fetchedAt: Date.now(),
          tools: [
            {
              name: "docs.list",
              group: "docs",
              description: "List server docs",
              inputSchema: { type: "object", properties: {} },
              policy: { mode: "read" },
              source: "remote",
            },
            {
              name: "orders.list",
              group: "orders",
              description: "List server orders",
              inputSchema: { type: "object", properties: {} },
              policy: { mode: "read" },
              source: "remote",
            },
            {
              name: "orders.refund",
              group: "orders",
              description: "Refund an order",
              inputSchema: { type: "object", properties: {} },
              policy: { mode: "write", confirmation: "required", dryRun: true },
              source: "remote",
            },
          ],
        };
      },
      async get(name) {
        return (await this.list(null)).tools.find((t) => t.name === name) ?? null;
      },
      async search() {
        return (await this.list(null)).tools;
      },
    };

    const remoteCli = createCli({
      name: "acme",
      version: "1.0.0",
      runtime: createRuntime({ catalog: remoteCatalog }),
      maxHelpTools: 2,
    });

    // Root --help includes dynamic server tools & truncates cleanly at maxHelpTools
    const ioRoot = createTestIo();
    expect(await remoteCli.execute(["--help"], ioRoot)).toBe(0);
    expect(ioRoot.out).toContain("Tools (3):");
    expect(ioRoot.out).toContain("docs list");
    expect(ioRoot.out).toContain("orders list");
    expect(ioRoot.out).toContain("... and 1 more.");

    // Group help (`orders --help` and bare `orders`) lists subgroup commands with [write] tag
    for (const argv of [["orders", "--help"], ["orders"]]) {
      const ioGroup = createTestIo();
      expect(await remoteCli.execute(argv, ioGroup)).toBe(0);
      expect(ioGroup.out).toContain("acme orders");
      expect(ioGroup.out).toContain("Commands (2):");
      expect(ioGroup.out).toContain("orders list");
      expect(ioGroup.out).toContain("orders refund [write]");
      expect(ioGroup.out).not.toContain("docs list");
    }

    // Group prefix with invalid flag still rejects with exit code 2
    const ioBadGroupFlag = createTestIo();
    expect(await remoteCli.execute(["orders", "--bogus", "--json"], ioBadGroupFlag)).toBe(2);
    expect(JSON.parse(ioBadGroupFlag.err).error.type).toBe("validation");

    // Unauthenticated root --help never fails (exit 0) and hints `auth login`
    const unauthMgr = createOAuth21Manager({
      namespace: "help-unauth",
      endpoints: { tokenEndpoint: "https://auth.example/token" },
      store: createMemoryStore(),
    });
    const unauthCli = createCli({
      name: "acme",
      version: "1.0.0",
      runtime: createRuntime({ catalog: remoteCatalog, auth: unauthMgr.resolver }),
      authManager: unauthMgr,
    });
    const ioUnauth = createTestIo();
    expect(await unauthCli.execute(["--help"], ioUnauth)).toBe(0);
    expect(ioUnauth.out).toContain("not logged in");
    expect(ioUnauth.out).toContain("acme auth login");

    // Offline / timed-out remote gateway still exits 0 quickly on `--help`
    const slowCatalog: CatalogProvider = {
      async list(_auth, opts) {
        await new Promise((resolve, reject) => {
          const timer = setTimeout(resolve, 5000);
          opts?.signal?.addEventListener("abort", () => {
            clearTimeout(timer);
            reject(new Error("aborted"));
          });
        });
        return { version: "v1", fetchedAt: Date.now(), tools: [] };
      },
      async get() {
        return null;
      },
      async search() {
        return [];
      },
    };
    const slowCli = createCli({
      name: "acme",
      version: "1.0.0",
      runtime: createRuntime({ catalog: slowCatalog }),
      helpTimeoutMs: 60,
    });
    const ioSlow = createTestIo();
    expect(await slowCli.execute(["--help"], ioSlow)).toBe(0);
    expect(ioSlow.out).toContain("could not fetch remote catalog");
  });
});
