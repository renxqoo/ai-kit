import { expect, it } from "bun:test";
import { createCli } from "@myriosx/toolkit/cli";
import {
  AuthenticationError,
  createRuntime,
  defineTool,
  type ToolOutput,
} from "@myriosx/toolkit/core";
import { forAll } from "../../core/__tests__/pbt.js";
import { createHttpMcpHandler } from "../index.js";
import { app, post } from "./http-fixture.js";

it("SDK, CLI, MCP text and structured content agree on each final result and exit category", async () => {
  let next: () => ToolOutput;
  let runs = 0;
  const runtime = createRuntime({
    tools: [
      defineTool({
        name: "item.save",
        policy: { mode: "write" },
        run() {
          runs++;
          return next();
        },
      }),
    ],
  });
  const cli = createCli({ name: "demo", runtime });
  const direct = createHttpMcpHandler({ ...app, runtime, mode: "direct" });
  const meta = createHttpMcpHandler({ ...app, runtime, mode: "meta" });
  try {
    await forAll({ seed: 1402, runs: 36 }, async (rng, i) => {
      const label = rng.string("abc汉?!", 0, 16);
      const row = { label, n: rng.int(-20, 20), optional: undefined };
      const shared = { rows: [row, row], when: new Date(i) };
      const variant = i % 6;
      const fault = new AuthenticationError({ subtype: "expired", message: "Expired", code: 401 });
      Object.defineProperty(fault, "details", {
        get() {
          throw new Error("provider detail");
        },
      });
      next = () => {
        switch (variant) {
          case 0:
            return { data: shared, meta: {} };
          case 1:
            return { data: [shared, null], meta: { count: 2 } };
          case 2:
            return { data: { id: 1n } };
          case 3:
            return { data: null, meta: { value: Infinity } };
          case 4:
            throw fault;
          default:
            throw Object.create(null);
        }
      };
      const before = runs;
      const sdk = await runtime.invoke({ tool: "item.save" });
      const ok = variant < 2;
      expect(sdk.ok).toBe(ok);
      if (ok) {
        const jsonRow = { label, n: row.n };
        const data = { rows: [jsonRow, jsonRow], when: new Date(i).toISOString() };
        expect(sdk).toStrictEqual({
          ok: true,
          tool: "item.save",
          ...(variant ? { data: [data, null], meta: { count: 2 } } : { data }),
        });
      } else {
        expect(sdk).toMatchObject({
          error: {
            subtype: variant === 4 ? "expired" : variant === 5 ? "unknown" : "contract_violation",
          },
        });
      }
      let out = "",
        err = "";
      const code = await cli.execute(["item", "save", "--json"], {
        stdout: {
          write(s) {
            out += s;
          },
        },
        stderr: {
          write(s) {
            err += s;
          },
        },
      });
      expect(code).toBe(ok ? 0 : variant === 4 ? 3 : 5);
      expect(ok ? err : out).toBe("");
      const body = JSON.parse(ok ? out : err);
      if (ok) {
        expect(body.source).toBe("item.save");
        body.tool = body.source;
        delete body.source;
      }
      const expected = JSON.parse(JSON.stringify(sdk));
      if (!ok) delete expected.tool;
      expect(body).toStrictEqual(expected);
      for (const mcp of [direct, meta]) {
        const params =
          mcp === direct
            ? { name: "item_save" }
            : { name: "invoke_tool", arguments: { name: "item.save" } };
        const res = await post(mcp, "tools/call", params);
        const { result } = (await res.json()) as {
          result: { content: { text: string }[]; structuredContent: unknown; isError?: boolean };
        };
        expect(Boolean(result.isError)).toBe(!ok);
        expect(result.structuredContent).toStrictEqual(expected);
        expect(JSON.parse(result.content[0]!.text)).toStrictEqual(expected);
      }
      expect(runs - before).toBe(4);
    });
  } finally {
    await Promise.all([direct.close(), meta.close()]);
  }
});
