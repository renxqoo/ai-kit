import { describe, expect, it } from "bun:test";
import { createMemoryStore, createOAuth21Manager, createRuntime, defineTool } from "@ai-kit/core";
import * as z from "zod";
import { forAll } from "../../../core/src/__tests__/pbt.js";
import { createCli, type CliIo } from "../index.js";

const ALNUM = "abcdefghijklmnopqrstuvwxyz";

function makeIo(): CliIo & { out: string; err: string } {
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
      isTTY: false,
      write(chunk: string) {
        out += chunk;
      },
    },
    stderr: {
      isTTY: false,
      write(chunk: string) {
        err += chunk;
      },
    },
  };
}

describe("@ai-kit/cli — Property Tests for Routing, Coercion, & Output Contract", () => {
  it("P8 (B6/H12): Prefix-overlapping routes never shadow longer tools, arrays coerce numbers, empty numbers & unknown short flags fail with exit 2, JSON output stays strictly well-formed", async () => {
    await forAll({ runs: 40, seed: 808 }, async (rng) => {
      const root = rng.string(ALNUM, 3, 6);
      const child = rng.string(ALNUM, 3, 6);
      const leaf = rng.string(ALNUM, 3, 6);
      // Avoid reserved built-in CLI commands
      if (["auth", "tools", "describe", "mcp"].includes(root)) return;

      const tRoot = defineTool({
        name: root,
        description: "Root",
        async run() {
          return { data: { hit: root } };
        },
      });
      const tChild = defineTool({
        name: `${root}.${child}`,
        description: "Child",
        input: z.object({
          ids: z.array(z.number().int()).optional(),
          limit: z.number().int().optional(),
        }),
        async run(_ctx, input) {
          return { data: { hit: `${root}.${child}`, ...input } };
        },
      });
      const tLeaf = defineTool({
        name: `${root}.${child}.${leaf}`,
        description: "Leaf",
        async run() {
          return { data: { hit: `${root}.${child}.${leaf}` } };
        },
      });

      const cli = createCli({
        name: "pbt-cli",
        version: "1.0.0",
        runtime: createRuntime({ tools: [tRoot, tChild, tLeaf] }),
      });

      // Longest space-separated route always wins over shorter prefix
      const ioLeaf = makeIo();
      expect(await cli.execute([root, child, leaf, "--json"], ioLeaf)).toBe(0);
      expect(ioLeaf.err).toBe("");
      expect(ioLeaf.out.endsWith("\n")).toBe(true);
      expect(JSON.parse(ioLeaf.out).data.hit).toBe(`${root}.${child}.${leaf}`);

      // Numeric array flags coerce to number[]
      const n1 = rng.int(-50, 50);
      const n2 = rng.int(-50, 50);
      const ioArr = makeIo();
      expect(
        await cli.execute([root, child, "--ids", String(n1), "--ids", String(n2), "--json"], ioArr),
      ).toBe(0);
      expect(JSON.parse(ioArr.out).data.ids).toEqual([n1, n2]);

      // Empty / whitespace numeric flag NEVER coerces to 0 -> exit 2 on stderr
      const ioEmpty = makeIo();
      expect(await cli.execute([root, child, "--limit=   ", "--json"], ioEmpty)).toBe(2);
      expect(ioEmpty.out).toBe("");
      expect(ioEmpty.err.endsWith("\n")).toBe(true);
      expect(JSON.parse(ioEmpty.err).ok).toBe(false);

      // Unknown short flag fails with exit 2
      const shortLetter = rng.pick(["a", "b", "x", "z", "n"]);
      const ioShort = makeIo();
      expect(await cli.execute([root, child, `-${shortLetter}`, "--json"], ioShort)).toBe(2);
      expect(ioShort.out).toBe("");
      expect(JSON.parse(ioShort.err).error.type).toBe("validation");
    });
  });

  it("validates built-in flags cleanly (`tools --help`, `describe` space syntax, `auth login --port` validation)", async () => {
    const t = defineTool({
      name: "orders.items.list",
      description: "List items",
      async run() {
        return { data: [] };
      },
    });
    const cli = createCli({
      name: "acme",
      version: "1.0.0",
      runtime: createRuntime({ tools: [t] }),
    });

    const ioToolsHelp = makeIo();
    expect(await cli.execute(["tools", "--help"], ioToolsHelp)).toBe(0);
    expect(ioToolsHelp.out).toContain("Usage: acme tools");

    const ioDescSpace = makeIo();
    expect(await cli.execute(["describe", "orders", "items", "list", "--json"], ioDescSpace)).toBe(
      0,
    );
    expect(JSON.parse(ioDescSpace.out).data.name).toBe("orders.items.list");

    const ioToolsUnknown = makeIo();
    expect(await cli.execute(["tools", "--bogus", "--json"], ioToolsUnknown)).toBe(2);
    expect(JSON.parse(ioToolsUnknown.err).error.type).toBe("validation");

    // Actual `auth login --port` validation (rejects invalid ports with exit 2 without touching network; accepts valid port)
    let tokenCalls = 0;
    const authManager = createOAuth21Manager({
      namespace: "cli-port-test",
      endpoints: { tokenEndpoint: "https://auth.example/token" },
      store: createMemoryStore(),
      fetch: async () => {
        tokenCalls++;
        return Response.json({ access_token: "tok_ok", expires_in: 300 });
      },
    });
    const authCli = createCli({
      name: "acme",
      version: "1.0.0",
      runtime: createRuntime({ tools: [t], auth: authManager.resolver }),
      authManager,
    });

    for (const badPort of ["abc", "99999", "65536", "-1", "12.5", ""]) {
      const ioBadPort = makeIo();
      expect(await authCli.execute(["auth", "login", "--port", badPort, "--json"], ioBadPort)).toBe(
        2,
      );
      expect(ioBadPort.out).toBe("");
      expect(JSON.parse(ioBadPort.err).error.type).toBe("validation");
    }
    expect(tokenCalls).toBe(0);

    for (const goodPort of ["0", "45123"]) {
      const ioGoodPort = makeIo();
      expect(
        await authCli.execute(
          ["auth", "login", "--flow", "client_credentials", "--port", goodPort, "--json"],
          ioGoodPort,
        ),
      ).toBe(0);
      expect(JSON.parse(ioGoodPort.out).data.authenticated).toBe(true);
    }
    expect(tokenCalls).toBe(2);
  });
});
