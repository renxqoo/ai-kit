import { closeSync, mkdtempSync, openSync, readSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { describe, expect, it } from "bun:test";
import {
  createHttpCatalog,
  createMemoryStore,
  createOAuth21Manager,
  createRuntime,
  defineTool,
  type CatalogProvider,
} from "@myriosx/toolkit/core";
import * as z from "zod";
import { forAll } from "../../core/__tests__/pbt.js";
import { createCli, defineTask, resolveOutcome, type CliIo } from "../index.js";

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

describe("@myriosx/toolkit/cli — Property Tests for Routing, Coercion, & Output Contract", () => {
  it("redirected stdin consumes only remaining bytes once and enforces the document limit", () => {
    const entry = resolve(import.meta.dir, "../../../../examples/static-cli/src/index.ts");
    const dir = mkdtempSync(resolve(tmpdir(), "cli-offset-"));
    const file = resolve(dir, "input");
    const limit = 1024 * 1024;
    try {
      for (const size of [0, 42, limit, limit + 1]) {
        const prefix = Buffer.from('{"name":"Already consumed"}\n');
        const suffix = size ? '{"name":"Remaining"}'.padEnd(size) : "";
        writeFileSync(file, prefix.toString() + suffix);
        const fd = openSync(file, "r");
        try {
          expect(readSync(fd, Buffer.alloc(prefix.length))).toBe(prefix.length);
          const run = () =>
            Bun.spawnSync({
              cmd: [process.execPath, entry, "hello.greet", "--json"],
              stdin: fd,
              timeout: 5000,
            });
          const result = run();
          if (size && size <= limit) {
            expect(result.exitCode, result.stderr.toString()).toBe(0);
            expect(JSON.parse(result.stdout.toString()).data.greeting).toBe("Hello, Remaining.");
          } else {
            expect(result.exitCode).toBe(2);
            expect(JSON.parse(result.stderr.toString()).error.subtype).toBe(
              size ? "payload_too_large" : "invalid_argument",
            );
          }
          if (size <= limit) expect(run().exitCode).toBe(2);
        } finally {
          closeSync(fd);
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reads a JSON document through a real Bun pipe and emits a single tool result", async () => {
    const entry = resolve(import.meta.dir, "../../../../examples/static-cli/src/index.ts");
    await forAll({ runs: 6, seed: 816 }, (rng) => {
      const name = rng.string(ALNUM + "名", 1, 12);
      const excited = rng.bool();
      const proc = Bun.spawnSync({
        cmd: [process.execPath, entry, "hello", "greet", "--json"],
        stdin: Buffer.from(JSON.stringify({ name, excited }) + (rng.bool() ? "\n" : "")),
      });
      expect(proc.exitCode).toBe(0);
      expect(proc.stderr.length).toBe(0);
      expect(JSON.parse(proc.stdout.toString())).toEqual({
        ok: true,
        source: "hello.greet",
        data: { greeting: `Hello, ${name}${excited ? "!" : "."}` },
      });
    });
  });

  it("P8: injected stdin behaves like a pipe unless explicitly marked as a TTY", async () => {
    const tool = defineTool({
      name: "sample",
      description: "Echo",
      input: z.object({ amount: z.number().optional() }),
      run: (_, data) => ({ data }),
    });
    const cli = createCli({
      name: "demo",
      version: "1",
      runtime: createRuntime({ tools: [tool] }),
    });
    for (const isTTY of [undefined, false, true]) {
      for (const amount of [0, -1, 50]) {
        let reads = 0;
        const io = makeIo();
        io.stdin = {
          isTTY,
          async readAll() {
            reads++;
            return JSON.stringify({ amount });
          },
        };
        expect(await cli.execute(["sample"], io)).toBe(0);
        expect(JSON.parse(io.out).data).toEqual(isTTY ? {} : { amount });
        expect(await cli.execute(["sample", "--amount", "2"], io)).toBe(0);
        expect(reads).toBe(isTTY ? 0 : 1);
      }
    }
  });

  it("never advertises ambiguous aliases or routes a business field to a framework flag", async () => {
    await forAll({ runs: 12, seed: 819 }, async (rng) => {
      const prefix = rng.string(ALNUM, 2, 6);
      const camel = prefix + "Id";
      const snake = prefix + "_id";
      const alias = prefix + "-id";
      const fields = rng.bool() ? [camel, snake] : [snake, camel];
      const tool = defineTool({
        name: "orders.save",
        description: "Save",
        input: z.object({
          yes: z.boolean().optional(),
          dryRun: z.boolean().optional(),
          [fields[0]!]: z.string().optional(),
          [fields[1]!]: z.string().optional(),
        }),
        policy: { mode: "write", confirmation: "required", dryRun: true },
        run: (_, input) => ({ data: input }),
      });
      const cli = createCli({
        name: "acme",
        version: "1",
        runtime: createRuntime({ tools: [tool] }),
      });
      const help = makeIo();
      expect(await cli.execute(["orders.save", "--help"], help)).toBe(0);
      expect(help.out).toContain("yes (via --input)");
      expect(help.out).toContain("--dryRun");
      expect(help.out).toContain("--" + camel);
      expect(help.out).toContain("--" + snake);
      expect(help.out).not.toContain("--" + alias);
      const ambiguous = makeIo();
      expect(await cli.execute(["orders.save", "--yes", "--" + alias, "ignored"], ambiguous)).toBe(
        2,
      );
      expect(JSON.parse(ambiguous.err).error.subtype).toBe("unknown_argument");
      const io = makeIo();
      expect(
        await cli.execute(
          ["orders.save", "-y", "--dryRun", "--" + camel, "a", "--" + snake, "b"],
          io,
        ),
      ).toBe(0);
      expect(JSON.parse(io.out).data).toEqual({ dryRun: true, [camel]: "a", [snake]: "b" });
      const input = makeIo();
      expect(await cli.execute(["orders.save", "--input", '{"yes":true}'], input)).toBe(10);
    });
  });

  it("keeps item types through nullable and referenced union branches, and shows all alternatives", async () => {
    await forAll({ runs: 16, seed: 817 }, async (rng) => {
      const union = rng.pick(["oneOf", "anyOf"]);
      const members = [{ type: "boolean" }, { type: "string" }];
      if (rng.bool()) members.reverse();
      const inputSchema = {
        type: "object",
        $defs: { List: { type: "array", items: { type: "integer" } } },
        properties: {
          ids: { [union]: [{ type: "null" }, { $ref: "#/$defs/List" }] },
          state: { [union]: members },
        },
      };
      const runtime = createRuntime({
        catalog: createHttpCatalog({
          baseUrl: "https://gateway.example",
          fetch: async () =>
            Response.json({
              version: "1",
              tools: [{ name: "batch.list", inputSchema, policy: { mode: "read" } }],
            }),
        }),
        invoker: {
          async invoke(_tool, input) {
            return { data: input };
          },
        },
      });
      const cli = createCli({ name: "acme", version: "1", runtime });
      const ids = [rng.int(-100, 0), rng.int(1, 100)];
      const io = makeIo();
      expect(
        await cli.execute(["batch.list", ...ids.flatMap((id) => ["--ids", String(id)])], io),
      ).toBe(0);
      expect(JSON.parse(io.out).data.ids).toEqual(ids);

      const state = rng.pick(["paused", "pending", "false"]);
      const stateIo = makeIo();
      expect(await cli.execute(["batch.list", "--state", state], stateIo)).toBe(0);
      expect(JSON.parse(stateIo.out).data.state).toBe(state === "false" ? false : state);
      const help = makeIo();
      expect(await cli.execute(["batch.list", "--help"], help)).toBe(0);
      expect(help.out).toContain(members.map((member) => member.type).join("|"));
    });
  });

  it("uses only schema-valid union conversions and preserves zero-padded string IDs", async () => {
    const tool = defineTool({
      name: "orders.find",
      description: "Look up orders by ID",
      input: z.object({
        id: z.union([z.string(), z.literal(0)]),
        code: z.union([z.number(), z.string()]),
        ids: z.array(z.union([z.literal(0), z.string()])),
        state: z.union([z.literal(false), z.string()]),
        payload: z.union([z.string(), z.object({ key: z.number() })]),
      }),
      positionalArgs: ["code"],
      run: (_, input) => ({ data: input }),
    });
    const cli = createCli({
      name: "acme",
      version: "1",
      runtime: createRuntime({ tools: [tool] }),
    });
    await forAll({ runs: 24, seed: 820 }, async (rng, i) => {
      const id = i === 0 ? "1234" : String(rng.int(1, 99999));
      const code = i % 2 === 0 ? "0".repeat(rng.int(1, 4)) + id : "900719925474099" + id + "1";
      const payload = rng.bool() ? { key: 3 } : { note: "text" };
      const io = makeIo();
      const args = [
        "orders.find",
        code,
        "--id",
        id,
        "--ids",
        "0",
        "--ids",
        "00",
        "--ids",
        id,
        "--state",
        "true",
        "--payload",
        JSON.stringify(payload),
      ];
      expect(await cli.execute(args, io)).toBe(0);
      expect(JSON.parse(io.out).data).toEqual({
        id,
        code,
        ids: [0, "00", id],
        state: "true",
        payload: "key" in payload ? payload : JSON.stringify(payload),
      });
    });
  });

  it("offers offline groups and commands while account catalog requests still signal a missing login", async () => {
    await forAll({ runs: 8, seed: 818 }, async (rng) => {
      const group = "local-" + rng.string(ALNUM, 3, 6);
      const name = group + ".check";
      const runtime = createRuntime({
        tools: [
          defineTool({
            name,
            description: "Offline",
            requireAuth: false,
            run: () => ({ data: { name } }),
          }),
          defineTool({ name: group + ".online", description: "Online", run: () => ({ data: {} }) }),
        ],
        auth: { mode: "local", resolve: async () => null },
      });
      const cli = createCli({ name: "acme", version: "1", runtime, defaultFormat: "json" });
      const groupIo = makeIo();
      expect(await cli.execute([group], groupIo)).toBe(0);
      expect(JSON.parse(groupIo.out).data.map((t: { name: string }) => t.name)).toEqual([name]);
      const human = makeIo();
      expect(await cli.execute([group, "--no-json"], human)).toBe(0);
      expect(human.out).toContain("Commands (1)");
      const run = makeIo();
      expect(await cli.execute([name], run)).toBe(0);
      expect(JSON.parse(run.out).data).toEqual({ name });
      for (const args of [[group, "online"], ["tools"], ["tools", group], ["tools", "--refresh"]]) {
        const io = makeIo();
        expect(await cli.execute(args, io)).toBe(3);
        expect(JSON.parse(io.err).error.type).toBe("authentication");
      }
    });
  });

  it("B10: CLI and SDK offline diagnostics agree after a failed catalog lookup", async () => {
    for (const status of [401, 500, 502, 503]) {
      const runtime = createRuntime({
        auth: { mode: "local", resolve: async () => ({ subject: "Alice", token: "" }) },
        catalog: createHttpCatalog({
          baseUrl: "https://gateway.example",
          fetch: async () => new Response(null, { status }),
        }),
        tools: [
          defineTool({
            name: "local.check",
            description: "Check",
            requireAuth: false,
            run: (ctx) => ({ data: { name: ctx.auth?.subject ?? null } }),
          }),
        ],
      });
      const data = { name: status === 401 ? null : "Alice" };
      expect(await runtime.invoke({ tool: "local.check" })).toMatchObject({ ok: true, data });
      const io = makeIo();
      const cli = createCli({ name: "demo", version: "1", runtime });
      expect(await cli.execute(["local.check", "--json"], io)).toBe(0);
      expect(JSON.parse(io.out).data).toEqual(data);
    }
  });

  it("P8: every built-in collision has an executable help spelling and an exact route", async () => {
    const reserved = ["tools", "auth", "describe", "mcp"];
    const names = reserved.flatMap((word) => [word, word + ".list", word + ".list.all"]);
    const calls: string[] = [];
    const tools = names.map((name) =>
      defineTool({
        name,
        description: "Operation",
        input: z.object({ value: z.string().optional() }),
        positionalArgs: ["value"],
        run(_, input) {
          calls.push(name);
          return { data: input };
        },
      }),
    );
    for (const order of [tools, tools.toReversed()]) {
      const cli = createCli({
        name: "acme",
        version: "1",
        runtime: createRuntime({ tools: order }),
      });
      const help = makeIo();
      expect(await cli.execute(["--help"], help)).toBe(0);
      for (const name of names) {
        const spelling = name.includes(".") ? name : "--tool " + name;
        expect(help.out).toContain("  " + spelling + "  ");
        const io = makeIo();
        calls.length = 0;
        expect(await cli.execute([...spelling.split(" "), "list", "--json"], io)).toBe(0);
        expect(calls).toEqual([name]);
        expect(JSON.parse(io.out)).toEqual({ ok: true, source: name, data: { value: "list" } });
      }
      calls.length = 0;
      const search = makeIo();
      expect(await cli.execute(["tools", "list", "--json"], search)).toBe(0);
      expect(JSON.parse(search.out).source).toBe("acme.tools");
      for (const args of [["--tool"], ["--tool", "missing"], ["--tool", "tools.missing"]]) {
        expect(await cli.execute(args, makeIo())).toBe(2);
      }
      expect(calls).toEqual([]);
    }
  });

  it("P8: omitting redundant scalar types on const and enum preserves flag values", async () => {
    const values = [0, -7, 3.5, true, false, "00", "true", "26"];
    for (const literal of ["const", "enum"]) {
      const tools = values.map((value, i) => ({
        name: "lookup.v" + i,
        policy: { mode: "read" },
        inputSchema: { properties: { code: { [literal]: literal === "const" ? value : [value] } } },
      }));
      const runtime = createRuntime({
        catalog: createHttpCatalog({
          baseUrl: "https://gateway.example",
          fetch: async () => Response.json({ version: "1", tools }),
        }),
        invoker: {
          async invoke(_, input) {
            return { data: input };
          },
        },
      });
      const cli = createCli({ name: "demo", version: "1", runtime });
      for (const [i, value] of values.entries()) {
        const io = makeIo();
        expect(await cli.execute([tools[i]!.name, "--code=" + value], io)).toBe(0);
        expect(JSON.parse(io.out).data).toEqual({ code: value });
      }
    }
  });

  it("P8: flags and JSON agree through root references, intersections and typed array items", async () => {
    await forAll({ runs: 18, seed: 823 }, async (rng, i) => {
      const fields = {
        properties: {
          count: { allOf: [{ type: "integer" }, { minimum: 1 }] },
          ids: { type: "array", items: { allOf: [{ $ref: "#/$defs/Id" }] } },
          archived: { allOf: [{ type: "boolean" }] },
        },
        required: ["count"],
      };
      const inputSchema = {
        $defs: { Fields: fields, Id: { type: "integer" } },
        ...[fields, { $ref: "#/$defs/Fields" }, { allOf: [{ $ref: "#/$defs/Fields" }] }][i % 3],
      };
      const sent: unknown[] = [];
      const runtime = createRuntime({
        catalog: createHttpCatalog({
          baseUrl: "https://gateway.example",
          fetch: async () =>
            Response.json({
              version: "1",
              tools: [{ name: "orders.list", inputSchema, policy: { mode: "read" } }],
            }),
        }),
        invoker: {
          async invoke(_, input) {
            sent.push(input);
            return { data: input };
          },
        },
      });
      const cli = createCli({ name: "acme", version: "1", runtime });
      const input = {
        count: rng.int(1, 100),
        ids: [rng.int(-99, 0), rng.int(1, 99)],
        archived: rng.bool(),
      };
      const flags = [
        "--count",
        String(input.count),
        ...input.ids.flatMap((id) => ["--ids", String(id)]),
        input.archived ? "--archived" : "--no-archived",
      ];
      for (const args of [flags, ["--input", JSON.stringify(input)]]) {
        expect(await cli.execute(["orders.list", ...args], makeIo())).toBe(0);
      }
      expect(await cli.execute(["orders.list", "--count", "0"], makeIo())).toBe(2);
      expect(sent).toEqual([input, input]);
      const help = makeIo();
      expect(await cli.execute(["orders.list", "--help"], help)).toBe(0);
      expect(help.out).toMatch(/--count\s+integer \(required\)/);
    });
  });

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

    for (const badPort of ["abc", "99999", "65536", "-1", "12.5", "", "1e2", "0x10", " 80"]) {
      const ioBadPort = makeIo();
      expect(await authCli.execute(["auth", "login", "--port", badPort, "--json"], ioBadPort)).toBe(
        2,
      );
      expect(ioBadPort.out).toBe("");
      expect(JSON.parse(ioBadPort.err).error.type).toBe("validation");
    }
    expect(tokenCalls).toBe(0);

    const validPorts = ["0", "45123", "65535"];
    for (const goodPort of validPorts) {
      const ioGoodPort = makeIo();
      expect(
        await authCli.execute(
          ["auth", "login", "--flow", "client_credentials", "--port", goodPort, "--json"],
          ioGoodPort,
        ),
      ).toBe(0);
      expect(JSON.parse(ioGoodPort.out).data.authenticated).toBe(true);
    }
    expect(tokenCalls).toBe(validPorts.length);
  });

  describe("P8b (R15)", () => {
    function forEachGroup(
      property: (
        cli: ReturnType<typeof createCli>,
        grp: string,
        strVal: string,
        numVal: number,
      ) => Promise<void>,
    ) {
      return forAll({ runs: 25, seed: 815 }, async (rng) => {
        const grp = rng.string(ALNUM, 4, 7);
        if (["auth", "tools", "describe", "mcp"].includes(grp)) return;

        const t1 = defineTool({
          name: `${grp}.alpha`,
          description: "Alpha op",
          input: z.object({
            id: z.union([z.number().int(), z.string()]),
          }),
          positionalArgs: ["id"],
          async run(_ctx, input) {
            return { data: { id: input.id, kind: typeof input.id } };
          },
        });
        const t2 = defineTool({
          name: `${grp}.beta`,
          description: "Beta op",
          async run() {
            return { data: { ok: true } };
          },
        });
        const customGrouped = defineTool({
          name: "flat-cmd",
          group: grp,
          description: "Custom group tool",
          async run() {
            return { data: { flat: true } };
          },
        });

        const cli = createCli({
          name: "acme",
          version: "1.0.0",
          runtime: createRuntime({ tools: [t1, t2, customGrouped] }),
          helpTimeoutMs: rng.pick([Number.NaN, Number.POSITIVE_INFINITY, -100, 10]),
          maxHelpTools: rng.pick([Number.NaN, Number.POSITIVE_INFINITY, 0, -5, 2]),
        });
        const strVal = `str_${rng.string(ALNUM, 3, 5)}`;
        const numVal = rng.int(1, 500);
        await property(cli, grp, strVal, numVal);
      });
    }

    it("renders root and positional help with non-finite limits", () =>
      forEachGroup(async (cli, grp) => {
        const ioHelp = makeIo();
        expect(await cli.execute(["--help"], ioHelp)).toBe(0);
        expect(ioHelp.err).toBe("");
        expect(ioHelp.out).toContain("Tools (3):");
        const ioToolHelp = makeIo();
        expect(await cli.execute([grp, "alpha", "--help"], ioToolHelp)).toBe(0);
        expect(ioToolHelp.out).toContain("Positional arguments: <id>");
      }));

    it("keeps JSON summaries and custom group help consistent", () =>
      forEachGroup(async (cli, grp) => {
        const ioGroupJson = makeIo();
        expect(await cli.execute([grp, "--json"], ioGroupJson)).toBe(0);
        expect(ioGroupJson.err).toBe("");
        const groupParsed = JSON.parse(ioGroupJson.out) as {
          ok: boolean;
          data: Array<{ name: string }>;
          meta: { group: string; count: number };
        };
        expect(groupParsed.ok).toBe(true);
        expect(groupParsed.meta.group).toBe(grp);
        expect(groupParsed.meta.count).toBe(3);

        // Custom group differing from name prefix does not print misleading `<bin> <grp> <subcommand>` usage
        const ioGroupHelp = makeIo();
        expect(await cli.execute([grp, "--help"], ioGroupHelp)).toBe(0);
        expect(ioGroupHelp.out).toContain("acme <tool>");
      }));

    it("coerces integer IDs and preserves text IDs", () =>
      forEachGroup(async (cli, grp, strVal, numVal) => {
        const ioStr = makeIo();
        expect(await cli.execute([grp, "alpha", "--id", strVal, "--json"], ioStr)).toBe(0);
        expect(JSON.parse(ioStr.out).data).toEqual({ id: strVal, kind: "string" });

        const ioNum = makeIo();
        expect(await cli.execute([grp, "alpha", "--id", String(numVal), "--json"], ioNum)).toBe(0);
        expect(JSON.parse(ioNum.out).data).toEqual({ id: numVal, kind: "number" });
      }));

    const remoteCat: CatalogProvider = {
      async list() {
        return {
          version: "v1",
          fetchedAt: Date.now(),
          tools: [
            {
              name: "ref.tool",
              description: "Uses $ref",
              inputSchema: {
                $defs: { Count: { type: "integer" } },
                type: "object",
                properties: { count: { $ref: "#/$defs/Count" } },
              },
              policy: { mode: "read" },
              source: "remote",
            },
          ],
        };
      },
      async get() {
        return (await this.list(null)).tools[0]!;
      },
      async search() {
        return (await this.list(null)).tools;
      },
    };

    function makeHybridCli() {
      const localDiag = defineTool({
        name: "local.env-check",
        description: "Offline diag",
        requireAuth: false,
        async run() {
          return { data: { offline: true } };
        },
      });
      const authMgr = createOAuth21Manager({
        namespace: "cli-p8b",
        endpoints: {
          tokenEndpoint: "https://auth.example/token",
          deviceAuthorizationEndpoint: "https://auth.example/device",
        },
        store: createMemoryStore(),
        deviceInitialPollDelayMs: 0,
        fetch: async (url) => {
          if (String(url).includes("/device")) {
            return Response.json({
              device_code: "dc_1",
              user_code: "WXYZ-1234",
              verification_uri: "https://auth.example/verify",
              expires_in: 300,
              interval: 1,
            });
          }
          return Response.json({ access_token: "tok_dev", expires_in: 300 });
        },
      });
      return createCli({
        name: "acme",
        version: "1.0.0",
        runtime: createRuntime({
          catalog: remoteCat,
          tools: [localDiag],
          auth: authMgr.resolver,
        }),
        authManager: authMgr,
      });
    }

    it("shows offline tools in root and group help when logged out", async () => {
      const hybridCli = makeHybridCli();
      const ioRootUnauth = makeIo();
      expect(await hybridCli.execute(["--help"], ioRootUnauth)).toBe(0);
      expect(ioRootUnauth.out).toContain("local env-check");
      expect(ioRootUnauth.out).toContain("not logged in");

      const ioLocalGroupUnauth = makeIo();
      expect(await hybridCli.execute(["local", "--help"], ioLocalGroupUnauth)).toBe(0);
      expect(ioLocalGroupUnauth.out).toContain("local env-check");
    });

    it("rejects unknown flags and auth commands before loading the catalog", async () => {
      const hybridCli = makeHybridCli();
      for (const badArgv of [
        ["--bogus", "--json"],
        ["--bogus", "--help"],
        ["--bogus", "--version"],
        ["auth", "bogus", "--help", "--json"],
      ]) {
        const ioBad = makeIo();
        expect(await hybridCli.execute(badArgv, ioBad)).toBe(2);
        expect(ioBad.out).toBe("");
      }
    });

    it("prints the device prompt to stderr while keeping stdout valid JSON", async () => {
      const hybridCli = makeHybridCli();
      const ioDevLogin = makeIo();
      expect(
        await hybridCli.execute(["auth", "login", "--flow", "device", "--json"], ioDevLogin),
      ).toBe(0);
      expect(ioDevLogin.err).toContain("WXYZ-1234");
      expect(JSON.parse(ioDevLogin.out).data.authenticated).toBe(true);
    });

    it("coerces integer flags through a $ref before sending the input to the gateway", async () => {
      const seenInputs: Record<string, unknown>[] = [];
      const refCli = createCli({
        name: "acme",
        version: "1.0.0",
        runtime: createRuntime({
          catalog: remoteCat,
          invoker: {
            async invoke(_t, input) {
              seenInputs.push(input);
              return { data: { received: input } };
            },
          },
        }),
      });
      await forAll({ runs: 12, seed: 821 }, async (rng, i) => {
        const count = i === 0 ? 42 : rng.int(-1000, 1000);
        seenInputs.length = 0;
        const ioRef = makeIo();
        expect(
          await refCli.execute(["ref", "tool", "--count", String(count), "--json"], ioRef),
        ).toBe(0);
        expect(seenInputs).toEqual([{ count }]);
      });
    });

    const unionTool = defineTool({
      name: "union.check",
      description: "Multi-type union flags",
      input: z.object({
        val: z.union([z.number().int(), z.number()]).optional(),
        flag: z.union([z.number().int(), z.boolean()]).optional(),
        mixed: z.union([z.boolean(), z.string()]).optional(),
        payload: z.union([z.string(), z.record(z.string(), z.unknown())]).optional(),
      }),
      async run(_ctx, input) {
        return { data: input };
      },
    });
    const unionCli = createCli({
      name: "acme",
      version: "1.0.0",
      runtime: createRuntime({ tools: [unionTool] }),
    });

    it("mixed unions coerce only declared types and preserve non-object payload text", async () => {
      await forAll({ runs: 24, seed: 824 }, async (rng, i) => {
        const val = i === 0 ? 3.5 : rng.int(-100, 100) / 2;
        const flag = i === 0 ? true : rng.pick([true, false, rng.int(2, 99)]);
        const mixed = i === 0 ? "custom" : rng.bool() ? rng.bool() : rng.string("abc", 1, 6);
        const payloads = ["42", "true", { a: 1 }, "false", "null", "[1]", { key: rng.int(1, 50) }];
        const payload = payloads[i % payloads.length]!;
        const raw = typeof payload === "string" ? payload : JSON.stringify(payload);
        const io = makeIo();
        expect(
          await unionCli.execute(
            [
              "union",
              "check",
              "--val",
              String(val),
              "--flag",
              String(flag),
              "--mixed=" + mixed,
              "--payload",
              raw,
              "--json",
            ],
            io,
          ),
        ).toBe(0);
        expect(JSON.parse(io.out).data).toEqual({ val, flag, mixed, payload });
      });
    });

    it("truncates wide TTY column names without misaligning the divider", async () => {
      await forAll({ runs: 12, seed: 822 }, async (rng, i) => {
        const header =
          i === 0
            ? "very_long_column_header_name_exceeding_forty_characters"
            : rng.string(ALNUM, 41, 200);
        const wideTool = defineTool({
          name: "wide.list",
          description: "Wide columns",
          async run() {
            return {
              data: [{ [header]: "val" }],
            };
          },
        });
        const wideCli = createCli({
          name: "acme",
          version: "1.0.0",
          runtime: createRuntime({ tools: [wideTool] }),
        });
        let wideOut = "";
        const wideIo: CliIo = {
          stdout: {
            isTTY: true,
            write(c) {
              wideOut += c;
            },
          },
          stderr: { isTTY: true, write() {} },
        };
        expect(await wideCli.execute(["wide", "list"], wideIo)).toBe(0);
        const [hdrLine, divLine] = wideOut.trim().split("\n");
        expect(hdrLine!.length).toBe(divLine!.length);
        expect(hdrLine!.length).toBe(40);
      });
    });
  });
});

it("explicit outcomes and task waits keep stdout machine-readable and report progress only for humans", async () => {
  for (const human of [true, false]) {
    let polls = 0;
    const seen: string[] = [];
    const cli = createCli({
      name: "sdk",
      plugins: [
        {
          name: "observer",
          onSettled: (record) => {
            seen.push(record.tool);
          },
        },
      ],
      tools: [
        defineTool({
          name: "article",
          run: () => resolveOutcome({ state: "failed", message: "rejected" }),
        }),
        defineTool({ name: "report", run: () => resolveOutcome({ state: "queued", id: "42" }) }),
        ...defineTask({
          name: "video",
          input: z.object({ prompt: z.string() }),
          intervalMs: 1,
          start: (_, input) => ({ state: "queued", id: input.prompt }),
          status: (_, id) =>
            polls++ === 0
              ? { id, state: "running", progress: 30 }
              : { id, state: "succeeded", progress: 100, data: { asset: "file" } },
        }),
      ],
    });
    const format = human ? "--no-json" : "--json";
    const io = makeIo();
    expect(await cli.execute(["video", "wait", "job123", format], io)).toBe(0);
    if (human) {
      expect(io.err).toBe("running 30%\nsucceeded 100%\n");
      expect(io.out).toContain("file");
    } else {
      expect(io.err).toBe("");
      expect(JSON.parse(io.out)).toEqual({
        ok: true,
        source: "video.wait",
        data: { asset: "file" },
      });
    }
    for (const [name, subtype] of [
      ["article", "operation_failed"],
      ["report", "task_pending"],
    ] as const) {
      const failure = makeIo();
      expect(await cli.execute([name, format], failure)).toBe(1);
      expect(failure.err).toContain(subtype);
      if (name === "report") expect(failure.err).toContain("42");
      expect(failure.out).toBe("");
    }
    expect(seen).toEqual(["video.wait", "article", "report"]);
  }
});
