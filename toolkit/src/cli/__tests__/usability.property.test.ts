import { expect, it } from "bun:test";
import {
  createRuntime,
  createMemoryStore,
  defineService,
  type AnyLocalTool,
} from "@myriosx/toolkit/core";
import * as z from "zod";
import { forAll } from "../../core/__tests__/pbt.js";
import { createCli, createGatewayCli, defineTool, type CliApp } from "../index.js";

function local(...tools: AnyLocalTool[]) {
  return createCli({ name: "demo", version: "1", runtime: createRuntime({ tools }) });
}

async function run(app: CliApp, ...argv: string[]) {
  let out = "";
  let err = "";
  const code = await app.execute(argv, {
    stdout: { isTTY: true, write: (s) => (out += s) },
    stderr: { write: (s) => (err += s) },
  });
  return { code, out, err };
}

it("a missing option value never consumes help or confirmation as write data", async () => {
  const writes: string[][] = [];
  const app = local(
    defineTool({
      name: "save",
      input: z.object({ label: z.string().optional() }),
      positionalArgs: ["label"],
      policy: { mode: "write", confirmation: "required", idempotency: "optional" },
      run(ctx, input) {
        writes.push([input.label ?? "", ctx.idempotencyKey ?? ""]);
        return { data: input };
      },
    }),
  );
  for (const token of ["-h", "-y", "--help", "--yes"]) {
    for (const flag of ["--label", "--idempotency-key", "--input", "--input-file"]) {
      const result = await run(app, "save", "--yes", flag, token, "--json");
      expect(result.code, flag + " " + token).toBe(2);
      expect(JSON.parse(result.err).error.subtype).toBe("missing_required");
      expect(writes).toEqual([]);
    }
    expect(
      (await run(app, "save", "--yes", "--label=" + token, "--idempotency-key=" + token)).code,
    ).toBe(0);
    expect((await run(app, "save", "--yes", "--", token)).code).toBe(0);
    expect(writes.splice(0)).toEqual([
      [token, token],
      [token, ""],
    ]);
  }
});

it("P8: repeated flags use each tuple position before the variable tail, like JSON", async () => {
  const tuple = {
    type: "array",
    prefixItems: [{ type: "integer" }, { type: "boolean" }, { type: "string" }],
    items: { type: "number" },
  };
  const app = local(
    defineTool({
      name: "typed",
      input: z.object({
        args: z.tuple([z.int(), z.boolean(), z.string()]).rest(z.number()).nullable(),
      }),
      run: (_, data) => ({ data }),
    }),
    ...defineService({
      operations: [
        {
          name: "referenced",
          policy: { mode: "read" },
          inputSchema: { $defs: { tuple }, properties: { args: { $ref: "#/$defs/tuple" } } },
        },
      ],
      invoke: (_, data) => ({ data }),
    }),
  );
  await forAll({ runs: 16 }, async (rng, i) => {
    const args = [
      rng.int(-50, 50),
      rng.bool(),
      "00" + i,
      ...Array.from({ length: i % 4 }, () => rng.int(1, 20) / 2),
    ];
    for (const name of ["typed", "referenced"]) {
      const flags = args.flatMap((value) => ["--args", String(value)]);
      const json = await run(app, name, "--json", "--input", JSON.stringify({ args }));
      expect(JSON.parse(json.out).data).toEqual({ args });
      const result = await run(app, name, "--json", ...flags);
      expect(result.code, result.err).toBe(0);
      expect(JSON.parse(result.out)).toEqual(JSON.parse(json.out));
    }
  });
});

it("a separated false confirmation or ambiguous preview never runs the write handler", async () => {
  let writes = 0;
  const app = local(
    defineTool({
      name: "draft.save",
      description: "Save",
      input: z.object({ label: z.string().optional() }),
      positionalArgs: ["label"],
      policy: { mode: "write", confirmation: "required", dryRun: true },
      run() {
        writes++;
        return { data: {} };
      },
    }),
  );
  for (const flag of ["-y", "--yes"]) {
    for (const value of ["false", "0", "False", "off", "no", " false "]) {
      const result = await run(app, "draft.save", flag, value);
      expect(writes).toBe(0);
      expect(result.code).not.toBe(0);
    }
    for (const value of ["false", "0"]) {
      expect((await run(app, "draft.save", flag, "--dry-run", value)).code).toBe(2);
      expect(writes).toBe(0);
    }
  }
  expect((await run(app, "draft.save", "--yes", "--", "false")).code).toBe(0);
  expect(writes).toBe(1);
});

it("scalar flags, aliases, positionals and controls cannot silently overwrite one another", async () => {
  const app = local(
    defineTool({
      name: "hello.greet",
      description: "Greet",
      positionalArgs: ["firstName"],
      input: z.object({ firstName: z.string(), excited: z.boolean().optional() }),
      run: (_, data) => ({ data }),
    }),
  );
  await forAll({ runs: 16 }, async (rng) => {
    const name = rng.string("abcXYZ", 1, 8);
    const flag = rng.pick(["--first-name", "--firstName"]);
    const excited = rng.bool();
    const bool = ["--excited", String(excited)];
    const args = rng.bool() ? [name, ...bool] : [...bool, name];
    expect(JSON.parse((await run(app, "hello", "greet", ...args, "--json")).out).data).toEqual({
      firstName: name,
      excited,
    });
    for (const parts of [
      [name, flag, "other"],
      [flag, name, "other"],
      [flag, name, "--firstName", "other"],
      [name, "--excited", "--no-excited"],
      [name, "-y", "--yes=false"],
      [name, "--dry-run", "--dry-run=false"],
      ["--input", "{}", "--input", JSON.stringify({ firstName: name })],
    ]) {
      const result = await run(app, "hello.greet", ...parts, "--json");
      expect(result.code).toBe(2);
      expect(JSON.parse(result.err).error.subtype).toBe("duplicate_argument");
    }
  });
});

it("human errors name the affected fields and suggest valid commands without echoing values", async () => {
  const app = local(
    defineTool({
      name: "notes.create",
      description: "Create",
      input: z.object({
        body: z.string(),
        noteTitle: z.string(),
        tag: z.enum(["post", "draft"]).optional(),
        limit: z.int().min(1).max(10).default(3),
      }),
      policy: { mode: "write", confirmation: "required", dryRun: true },
      examples: [{ noteTitle: "Bob's", body: "Hello" }],
      run: () => ({ data: {} }),
    }),
  );
  const missing = await run(app, "notes", "create");
  for (const part of ["--note-title", "--body", "demo notes create --help"])
    expect(missing.err).toContain(part);
  expect(missing.err).not.toContain("undefined");
  expect(missing.err).toContain("Missing required");
  const typo = await run(app, "notes", "craete", "private-value");
  expect(typo.err).toContain("demo notes create");
  expect(typo.err).not.toContain("private-value");
  const bad = await run(app, "notes.create", "--note-titel=private-value", "--json");
  expect(JSON.parse(bad.err).error.hint).toContain("--note-title");
  expect(bad.err).not.toContain("private-value");
  const help = await run(app, "notes.create", "--help");
  for (const part of [
    "post",
    "draft",
    "1..10",
    "default: 3",
    "demo notes create --dry-run --input",
  ])
    expect(help.out).toContain(part);
  const preview = await run(app, "notes.create", "--body=x", "--noteTitle=test", "--dry-run");
  expect(preview.out).toContain("Dry run");
  const confirm = await run(app, "notes.create", "--body=x", "--noteTitle=test");
  expect(confirm.err).toContain("--yes");
  expect(confirm.err).toContain("--dry-run");
  const listing = await run(app, "tools", "create", "--verbose", "--json");
  expect(JSON.parse(listing.out).data[0].inputSchema.required).toEqual(["body", "noteTitle"]);
});

it("pagination preserves filters, order and a resumable cursor across bounded reads", async () => {
  await forAll({ runs: 16 }, async (rng) => {
    const total = rng.int(3, 20);
    const cap = rng.int(1, total - 1);
    const seen: number[] = [];
    const app = local(
      defineTool({
        name: "orders.list",
        description: "Orders",
        input: z.object({ status: z.literal("paid"), nextToken: z.string().optional() }),
        run(_, { nextToken }) {
          const n = Number(nextToken ?? 0);
          seen.push(n);
          return {
            data: [{ n }],
            meta: {
              count: 1,
              pagination:
                n + 1 === total
                  ? { complete: true, total }
                  : { complete: false, total, nextToken: String(n + 1) },
            },
          };
        },
      }),
    );
    const page = (...args: string[]) => run(app, "orders.list", "--status=paid", ...args);
    const first = await page();
    expect(first.out).toContain("--next-token");
    expect(first.out).toContain("--all");
    expect(seen).toEqual([0]);
    const capped = await page("--all=1");
    expect(capped.out).toContain("Page limit reached");
    expect(capped.out).toContain("--next-token='1'");
    seen.length = 0;
    const partial = JSON.parse((await page("--all=" + cap, "--json")).out);
    expect(partial.meta).toMatchObject({
      count: cap,
      pagination: { complete: false, total, nextToken: String(cap) },
    });
    const rest = JSON.parse((await page("--next-token", String(cap), "--all", "--json")).out);
    expect(rest.meta).toMatchObject({ count: total - cap, pagination: { complete: true, total } });
    expect([...partial.data, ...rest.data]).toEqual(
      Array.from({ length: total }, (_, n) => ({ n })),
    );
    expect(seen).toEqual(Array.from({ length: total }, (_, n) => n));
  });
});

it("pagination refuses loops and malformed pages, and leaves business --all untouched", async () => {
  for (const nextToken of ["repeat", undefined]) {
    let calls = 0;
    const app = local(
      defineTool({
        name: "page",
        description: "Page",
        input: z.object({ nextToken: z.string().optional() }),
        run() {
          calls++;
          return { data: [], meta: { pagination: { complete: false, nextToken } } };
        },
      }),
    );
    const invalid = await run(app, "page", "--all=0");
    expect(invalid.code).toBe(2);
    expect(calls).toBe(0);
    const failed = await run(app, "page", "--all", "--json");
    expect(failed.out).toBe("");
    expect(JSON.parse(failed.err).error.subtype).toBe("invalid_pagination");
    expect(calls).toBe(nextToken ? 2 : 1);
  }
  for (const field of ["all", "All"]) {
    const app = local(
      defineTool({
        name: "select",
        description: "Select",
        input: z.object({ nextToken: z.string().optional(), [field]: z.boolean() }),
        run: (_, data) => ({ data }),
      }),
    );
    expect(JSON.parse((await run(app, "select", "--all", "--json")).out).data).toEqual({
      [field]: true,
    });
  }
});

it("a local CLI needs only a name and tools, with optional built-in stdio", async () => {
  const tool = defineTool({ name: "ping", run: () => ({ data: { alive: true } }) });
  const app = createCli({ name: "demo", tools: [tool] });
  expect((await run(app, "--version")).out).toBe("demo/0.0.0\n");
  expect(JSON.parse((await run(app, "ping", "--json")).out).data).toEqual({ alive: true });
  expect((await app.runtime.describeTool("ping"))?.description).toBe("ping");
  expect((await run(app, "--help")).out).toContain("stdio MCP");
  expect(
    (await run(createCli({ name: "demo", tools: [tool], mcp: false }), "--help")).out,
  ).not.toContain("stdio MCP");
});

it("gateway shorthand shares the configured transport and store across discovery and execution", async () => {
  const calls: string[] = [];
  const options = {
    name: "company",
    gateway: "https://gateway.test/api",
    oauth: { staticBearerToken: "demo-fixture" },
    store: createMemoryStore(),
    fetch: async (url: string | URL | Request) => {
      calls.push(String(url));
      return Response.json(
        String(url).endsWith("/v1/tools")
          ? { tools: [{ name: "hello", policy: { mode: "read" } }] }
          : { data: { greeting: "Hello" } },
      );
    },
  };
  const app = createGatewayCli(options);
  expect(calls).toEqual([]);
  expect((await app.authManager.status()).authenticated).toBe(true);
  expect((await run(app, "tools", "--verbose", "--json")).code).toBe(0);
  expect(
    JSON.parse((await run(createGatewayCli(options), "hello", "--json")).out).data.greeting,
  ).toBe("Hello");
  expect(calls).toEqual([
    options.gateway + "/v1/tools",
    options.gateway + "/v1/tools/hello/invoke",
  ]);
});

it("auto paging stops at its default budget and never repeats writes or publishes partial results", async () => {
  for (const mode of ["write", "read", "failed"] as const) {
    let calls = 0;
    const app = createCli({
      name: "demo",
      tools: [
        defineTool({
          name: "scan",
          input: z.object({ nextToken: z.string().optional() }),
          policy: mode === "write" ? { mode } : { mode: "read" },
          run() {
            calls++;
            if (mode === "failed" && calls === 2) throw new Error("page failed");
            return {
              data: [{ n: calls }],
              meta: { pagination: { complete: false, nextToken: String(calls) } },
            };
          },
        }),
      ],
    });
    const result = await run(app, "scan", "--all", "--json");
    if (mode === "read") {
      expect(calls).toBe(50);
      expect(JSON.parse(result.out).meta).toMatchObject({
        count: 50,
        pagination: { complete: false, nextToken: "50" },
      });
    } else {
      expect(calls).toBe(mode === "write" ? 0 : 2);
      expect(result.code).not.toBe(0);
      expect(result.out).toBe("");
    }
  }
});

it("human gateway errors still report a useful message with nonstandard issue details", async () => {
  for (const issues of [{ field: "id" }, [null], [{ path: ["id"] }], "invalid"]) {
    const app = createGatewayCli({
      name: "demo",
      gateway: "https://gateway.test",
      store: createMemoryStore(),
      oauth: { staticBearerToken: "demo-fixture" },
      fetch: async (url) =>
        String(url).endsWith("/v1/tools")
          ? Response.json({ tools: [{ name: "find", policy: { mode: "read" } }] })
          : Response.json({ message: "Unknown field", details: { issues } }, { status: 422 }),
    });
    const failed = await run(app, "find");
    expect(failed.code).toBe(2);
    expect(failed.err).toContain("Unknown field");
    expect(failed.err).toContain("demo find --help");
  }
});

it("gateway CLI rejects invalid confirmation and tells callers to reconcile an uncertain write", async () => {
  for (const confirmation of ["require", "required"]) {
    let commits = 0;
    const app = createGatewayCli({
      name: "demo",
      gateway: "https://gateway.example",
      store: createMemoryStore(),
      oauth: { staticBearerToken: "test" },
      fetch: async (url) => {
        if (String(url).endsWith("/v1/tools")) {
          return Response.json({
            tools: [{ name: "save", policy: { mode: "write", confirmation } }],
          });
        }
        commits++;
        return new Response(null, { status: 401 });
      },
    });
    const result = await run(app, "save", "--yes", "--json");
    if (confirmation === "require") {
      expect(result.code).toBe(5);
      expect(JSON.parse(result.err).error.subtype).toBe("invalid_catalog_response");
      expect(commits).toBe(0);
    } else {
      expect(result.code).toBe(3);
      expect(JSON.parse(result.err).error).toMatchObject({ code: 401, retryable: false });
      expect(commits).toBe(1);
      expect((await run(app, "save", "--yes")).err).toContain(
        "Check whether the write took effect",
      );
      expect(commits).toBe(2);
    }
  }
});
