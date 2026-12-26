import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { parse } from "yaml";
import { z } from "zod";
import { forAll } from "../../core/__tests__/pbt.js";
import { ApiError } from "../../core/errors/index.js";
import { createCli, defineTool, type CliApp, type CliIo } from "../index.js";

async function run(
  app: CliApp,
  argv: string[],
  pipe?: string,
  options: Partial<CliIo> = {},
  signal?: AbortSignal,
) {
  let out = "",
    err = "";
  const code = await app.execute(
    argv,
    {
      stdout: { write: (s) => (out += s) },
      stderr: { write: (s) => (err += s) },
      stdin: { isTTY: pipe === undefined, readAll: async () => pipe ?? "" },
      ...options,
    },
    signal,
  );
  return { out, err, code };
}

test("CSV, YAML, table and JSON share projection, preserve quoting, and honor business flags", async () => {
  const row = { id: 1, name: 'A, "B"\n二', extra: "omit" };
  const app = createCli({
    name: "co",
    tools: [
      defineTool({ name: "users.list", run: () => ({ data: [row], meta: { count: 1 } }) }),
      defineTool({
        name: "export",
        input: z.object({ format: z.string(), fields: z.string(), verbose: z.boolean() }),
        run: (_, data) => ({ data }),
      }),
    ],
  });
  const exportRows = async (format: string) =>
    (await run(app, ["users", "list", "--fields=name,id", "--format", format])).out;
  expect(await exportRows("csv")).toBe('name,id\r\n"A, ""B""\n二",1\r\n');
  expect(parse(await exportRows("yaml"))).toEqual([{ name: row.name, id: 1 }]);
  expect(JSON.parse(await exportRows("json"))).toEqual([{ name: row.name, id: 1 }]);
  expect(await exportRows("table")).toContain("name");
  expect(await exportRows("table")).not.toContain("omit");
  expect(JSON.parse((await run(app, ["users.list", "--json", "--fields", "id"])).out)).toEqual({
    ok: true,
    source: "users.list",
    data: [{ id: 1 }],
    meta: { count: 1 },
  });
  const business = await run(app, [
    "export",
    "--format",
    "md",
    "--fields=a",
    "--verbose",
    "--cli-format",
    "json",
  ]);
  expect(JSON.parse(business.out)).toEqual({ format: "md", fields: "a", verbose: true });
  expect(business.err).toBe("");
});

test("bounded workers preserve input order, honor cancellation and invoke each row through plugins", async () => {
  let busy = 0,
    peak = 0,
    observed = 0;
  const app = createCli({
    name: "co",
    plugins: [
      {
        name: "audit",
        onSettled() {
          observed++;
        },
      },
    ],
    tools: [
      defineTool({
        name: "read",
        input: z.strictObject({ id: z.int() }),
        async run(_ctx, { id }) {
          peak = Math.max(peak, ++busy);
          await Bun.sleep(id % 3);
          busy--;
          return { data: { id } };
        },
      }),
    ],
  });
  await forAll({ runs: 12 }, async (rng) => {
    const n = rng.int(2, 14),
      workers = rng.int(1, 8);
    busy = peak = observed = 0;
    const input = Array.from({ length: n }, (_, id) => ({ id }));
    const { out, code } = await run(
      app,
      ["read", "--concurrency=" + workers, ...(rng.bool() ? ["--input", "-"] : [])],
      JSON.stringify(input),
    );
    expect(code).toBe(0);
    expect(JSON.parse(out).data).toEqual(input);
    expect(peak).toBe(Math.min(n, workers));
    expect(observed).toBe(n);
  });
  const ac = new AbortController();
  let starts = 0;
  const cancel = createCli({
    name: "co",
    tools: [
      defineTool({
        name: "test",
        async run() {
          starts++;
          ac.abort();
          return { data: null };
        },
      }),
    ],
  });
  const failed = await run(cancel, ["test", "--concurrency=1"], "[{},{},{}]", {}, ac.signal);
  expect(failed.code).not.toBe(0);
  expect(starts).toBe(1);
  expect(JSON.parse(failed.err).error.details.results[2]).toEqual({ ok: false, skipped: true });
});

test("write batches cannot bypass confirmation or share a key, and partial failures keep row status", async () => {
  const writes: string[] = [];
  const app = createCli({
    name: "co",
    tools: [
      defineTool({
        name: "save",
        input: z.strictObject({ name: z.string() }),
        policy: { mode: "write", confirmation: "required", dryRun: true, idempotency: "optional" },
        run(_, data) {
          writes.push(data.name);
          return { data };
        },
      }),
    ],
  });
  const items = JSON.stringify([{ name: "a" }, { name: "b" }]);
  expect((await run(app, ["save"], items)).code).toBe(10);
  expect((await run(app, ["save", "--dry-run"], items)).code).toBe(0);
  for (const flag of [
    "--concurrency=0",
    "--concurrency=65",
    "--concurrency=1.5",
    "--format=bad",
    "--fields=x,x",
    "--idempotency-key=shared",
    "--interactive",
    "--all",
  ]) {
    expect((await run(app, ["save", "--yes", flag], items)).code).toBe(2);
  }
  for (const invalid of [
    "[]",
    '[{"name":"ok"},null]',
    JSON.stringify(Array(1001).fill({ name: "x" })),
  ]) {
    expect((await run(app, ["save", "--yes"], invalid)).code).toBe(2);
  }
  expect(writes).toEqual([]);
  const result = await run(app, ["save", "--yes", "--batch"], '[{"name":"ok"},{},{"name":"done"}]');
  expect(result.code).toBe(2);
  expect(result.out).toBe("");
  expect(JSON.parse(result.err).error).toMatchObject({
    subtype: "batch_failed",
    retryable: false,
    details: {
      results: [{ ok: true }, { ok: false, error: { type: "validation" } }, { ok: true }],
    },
  });
  expect(writes).toEqual(["ok", "done"]);
});

test("examples and interactive fields use the tool schema without implying write confirmation", async () => {
  const writes: unknown[] = [];
  const app = createCli({
    name: "co",
    tools: [
      defineTool({
        name: "users.create",
        input: z.strictObject({ email: z.email(), age: z.int(), opt: z.boolean().optional() }),
        policy: {
          mode: "write",
          dryRun: true,
          confirmation: "required",
          sensitiveFields: ["/email"],
        },
        run(_, input) {
          writes.push(input);
          return { data: input };
        },
      }),
    ],
  });
  const example = await run(app, ["users", "create", "--examples"], "garbage");
  expect(example.out).toContain("co users create --dry-run");
  expect(example.out).toContain("ada@example.com");
  for (const argv of [["--examples"], ["users", "--examples"]]) {
    expect((await run(app, argv)).out).toContain("co users create --dry-run");
  }
  const prompts: string[] = [];
  const prompt = async (key: string) => {
    prompts.push(key);
    return "28";
  };
  const argv = ["users.create", "--email=ada@example.com", "--interactive"];
  expect((await run(app, argv, undefined, { prompt })).code).toBe(10);
  expect(prompts).toEqual(["--age"]);
  expect(writes).toHaveLength(0);
  expect((await run(app, [...argv, "--yes"], undefined, { prompt })).code).toBe(0);
  expect(writes).toEqual([{ email: "ada@example.com", age: 28 }]);
  const error = await run(app, ["users.create", "--no-json", "--email=bad", "--age=42"]);
  expect(error.err).toContain("ada@example.com");
  expect(error.err).not.toContain("pattern");
});

test("completion scripts route subcommands and omit unsafe catalog tokens", async () => {
  const app = createCli({
    name: "co",
    reservedFlags: ["env", "config"],
    tools: [
      defineTool({
        name: "users.list",
        input: z.object({ nextToken: z.string(), "$(nope)": z.string() }),
        run: () => ({ data: [] }),
      }),
    ],
  });
  for (const shell of ["bash", "zsh", "fish"]) {
    const { code, out } = await run(app, ["completion", shell]);
    expect(code).toBe(0);
    expect(out).toContain("--next-token");
    expect(out).toContain("--all");
    expect(out).not.toContain("nope");
    if (Bun.which(shell)) expect(spawnSync(shell, ["-n"], { input: out }).status).toBe(0);
    if (shell === "fish" && Bun.which(shell)) {
      const result = spawnSync(shell, ["-N"], {
        input: out + '\ncomplete -C "co --env dev users list --next"\n',
        encoding: "utf8",
      });
      expect(result.stdout.trim()).toBe("--next-token");
    }
    if (shell === "bash" && Bun.which(shell)) {
      const test = spawnSync(shell, [], {
        input:
          out +
          '\nCOMP_WORDS=(co --config env.yaml --env=dev users list --json --limit 5 --next); COMP_CWORD=9; _ai_kit_co; echo "${COMPREPLY[@]}"',
        encoding: "utf8",
      });
      expect(test.stdout.trim()).toBe("--next-token");
    }
  }
});

test("batch projection applies to each result before aggregation and on partial failures", async () => {
  const app = createCli({
    name: "co",
    humanFormatters: { list: () => "single only" },
    tools: [
      defineTool({
        name: "list",
        input: z.strictObject({ id: z.int() }),
        run: (_ctx, { id }) => ({ data: [{ id, secret: "omit" }] }),
      }),
    ],
  });
  const input = '[{"id":1},{"id":2}]';
  const command = ["list", "--fields=id"];
  const json = await run(app, [...command, "--format=json"], input);
  expect(JSON.parse(json.out)).toEqual([[{ id: 1 }], [{ id: 2 }]]);
  expect((await run(app, [...command, "--format=csv"], input)).out).toBe("id\r\n1\r\n2\r\n");
  const failed = await run(app, [...command, "--json"], '[{"id":1},{}]');
  expect(failed.err).not.toContain("omit");
  expect(JSON.parse(failed.err).error.details.results[0].data).toEqual([{ id: 1 }]);
  expect((await run(app, ["list", "--no-json"], input)).out).not.toContain("single only");
});

test("wide data requires explicit columns, human rendering respects explicit selection", async () => {
  const app = createCli({
    name: "co",
    tools: [
      defineTool({
        name: "wide",
        run: () => ({ data: Array.from({ length: 500 }, (_, i) => ({ ["key" + i]: i })) }),
      }),
      defineTool({
        name: "seven",
        run: () => ({ data: [{ a: 1, b: 2, c: 3, d: 4, e: 5, f: 6, g: 7 }] }),
      }),
    ],
  });
  for (const format of ["csv", "table"]) {
    const wide = await run(app, ["wide", "--format", format]);
    expect(wide.code).toBe(2);
    expect(wide.err).toContain("--fields");
    expect((await run(app, ["wide", "--fields=key1", "--format", format])).code).toBe(0);
  }
  expect((await run(app, ["seven", "--fields=a,b,c,d,e,f,g", "--no-json"])).out).toContain("g");
});

test("conflicting --input - never starts a pipe read", async () => {
  let reads = 0;
  const app = createCli({
    name: "co",
    tools: [
      defineTool({
        name: "save",
        input: z.object({ name: z.string() }),
        run: () => ({ data: null }),
      }),
    ],
  });
  const result = await run(app, ["save", "--input", "-", "--name=Alice"], undefined, {
    stdin: {
      isTTY: false,
      async readAll() {
        reads++;
        return "{}";
      },
    },
  });
  expect(result.code).toBe(2);
  expect(reads).toBe(0);
});

test("oversized batch results stop scheduling before the next item and preserve completion status", async () => {
  let calls = 0;
  const data = { text: "x".repeat(1024 * 1024) };
  const app = createCli({
    name: "co",
    tools: [
      defineTool({
        name: "large",
        run() {
          calls++;
          return { data };
        },
      }),
    ],
  });
  const result = await run(app, ["large", "--concurrency=1"], JSON.stringify(Array(20).fill({})));
  expect(result.code).toBe(2);
  const { error } = JSON.parse(result.err);
  expect(error.subtype).toBe("payload_too_large");
  expect(error.details.results[15]).toMatchObject({ ok: true, meta: { omitted: true } });
  expect(error.details.results[16]).toEqual({ ok: false, skipped: true });
  expect(calls).toBe(16);
});

test("formatting errors after successful writes preserve the completion count without suggesting replay", async () => {
  let commits = 0;
  const app = createCli({
    name: "co",
    tools: [
      defineTool({
        name: "save",
        policy: { mode: "write", confirmation: "required", dryRun: true },
        run() {
          commits++;
          return {
            data: Object.fromEntries(Array.from({ length: 129 }, (_, i) => ["col" + i, i])),
          };
        },
      }),
    ],
  });
  for (const format of ["csv", "table"])
    for (const count of [1, 2, 5]) {
      commits = 0;
      const input = count === 1 ? "{}" : JSON.stringify(Array(count).fill({}));
      const { code, out, err } = await run(app, ["save", "--yes", "--format", format], input);
      expect(commits).toBe(count);
      expect(out).toBe("");
      expect(JSON.parse(err).error).toMatchObject({
        type: "internal",
        subtype: "output_failed",
        retryable: false,
        details: { completed: count },
      });
      expect(code).toBe(5);
    }
});

test("the batch result budget counts the exact UTF-8 status array, including separators and brackets", async () => {
  const limit = 16 * 1024 * 1024;
  const data = { note: "" };
  const app = createCli({
    name: "co",
    tools: [defineTool({ name: "load", run: () => ({ data }) })],
  });
  for (const count of [1, 3]) {
    const rows = Array(count).fill({ ok: true, data: { note: "" } });
    const budget = limit - Buffer.byteLength(JSON.stringify(rows));
    const input = JSON.stringify(Array(count).fill({}));
    for (const extra of [0, 1]) {
      const size = Math.floor(budget / count) + extra;
      data.note = "好".repeat(Math.floor(size / 3)) + "x".repeat(size % 3);
      const { code, err } = await run(app, ["load", "--concurrency=1", "--format=json"], input);
      expect(code).toBe(extra ? 2 : 0);
      if (extra) {
        const { error } = JSON.parse(err);
        expect(error.subtype).toBe("payload_too_large");
        expect(error.details.results.every((row: { ok: boolean }) => row.ok)).toBe(true);
        expect(Buffer.byteLength(JSON.stringify(error.details.results))).toBeLessThanOrEqual(limit);
      }
    }
  }
});

test("a broken verbose timing sink cannot change a write result or hide the delivery error", async () => {
  let writes = 0;
  const app = createCli({
    name: "co",
    tools: [
      defineTool({
        name: "save",
        policy: { mode: "write", confirmation: "required" },
        run() {
          writes++;
          return { data: { ok: true } };
        },
      }),
    ],
  });
  for (const count of [1, 3])
    for (const brokenOutput of [true, false]) {
      writes = 0;
      let err = "",
        timings = 0;
      const input = count === 1 ? "{}" : JSON.stringify(Array(count).fill({}));
      const { code } = await run(app, ["save", "--verbose", "--yes"], input, {
        stdout: {
          write() {
            if (brokenOutput) throw new Error("broken output");
          },
        },
        stderr: {
          write(line) {
            if (line.startsWith("save ")) {
              timings++;
              throw new Error("timing sink down");
            }
            err += line;
          },
        },
      });
      expect(writes).toBe(count);
      expect(timings).toBe(1);
      expect(code).toBe(brokenOutput ? 5 : 0);
      if (brokenOutput)
        expect(JSON.parse(err).error).toMatchObject({
          subtype: "output_failed",
          details: { completed: count },
          retryable: false,
        });
      else expect(err).toBe("");
    }
});

test("batch compaction preserves success, provider failure and unstarted rows within the byte limit", async () => {
  const budget = 16 * 1024 * 1024;
  const rows = [
    { ok: true, data: { note: "" } },
    { ok: false, skipped: true },
    { ok: false, skipped: true },
  ];
  const data = { note: "x".repeat(budget - Buffer.byteLength(JSON.stringify(rows))) };
  for (const subtype of ["failed", "z".repeat(129)]) {
    let diagnostics = "";
    let calls = 0;
    const app = createCli({
      name: "co",
      tools: [
        defineTool({
          name: "save",
          policy: { mode: "write" },
          run() {
            if (++calls === 1) return { data };
            throw new ApiError({ subtype, message: "row failed".repeat(50) });
          },
        }),
      ],
    });
    const result = await run(app, ["save", "--concurrency=1", "--verbose"], "[{},{},{}]", {
      stderr: {
        write(line) {
          if (line.startsWith("save ")) throw new Error("timing sink down");
          diagnostics += line;
        },
      },
    });
    expect(result.code).toBe(2);
    expect(calls).toBe(2);
    const error = JSON.parse(diagnostics).error;
    expect(error).toMatchObject({ subtype: "payload_too_large", retryable: false });
    expect(error.details.results).toMatchObject([
      { ok: true, meta: { omitted: true } },
      { ok: false, error: { type: "api", subtype: subtype.length <= 128 ? subtype : "omitted" } },
      { ok: false, skipped: true },
    ]);
    expect(Buffer.byteLength(JSON.stringify(error.details.results))).toBeLessThanOrEqual(budget);
  }
});
