import { describe, expect, it } from "bun:test";
import { createRuntime, defineTool } from "@ai-kit/core";
import * as z from "zod";
import { createCli, type CliIo } from "../index.js";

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

describe("@ai-kit/cli", () => {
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
});
