import { expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolDescriptor } from "@myriosx/toolkit/core";
import { parseGlobalFlags, parseToolArguments } from "../index.js";

const tool: ToolDescriptor = {
  name: "batch.list",
  source: "remote",
  description: "List batches",
  policy: { mode: "read" },
  positionalArgs: ["batchId"],
  inputSchema: {
    type: "object",
    $defs: { count: { type: "integer" }, token: { type: "string" } },
    allOf: [
      { properties: { batchId: { $ref: "#/$defs/token" }, nextToken: { $ref: "#/$defs/token" } } },
      {
        properties: {
          isReady: { type: "boolean" },
          rowValues: {
            type: ["array", "null"],
            prefixItems: [{ $ref: "#/$defs/token" }, { type: "boolean" }],
            items: { $ref: "#/$defs/count" },
          },
        },
      },
    ],
  },
};

it("canonical and kebab flags share tuple position, references and duplicate checks", async () => {
  const global = parseGlobalFlags([
    "--json",
    "batch.list",
    "--row-values=001",
    "--rowValues",
    "false",
    "--no-is-ready",
    "--row-values",
    "-5",
    "--rowValues=7",
    "--next-token=002",
    "--all=3",
    "--",
    "--no-json",
  ]);
  expect(global.format).toBe("json");
  expect(await parseToolArguments(tool, global.rest.slice(1))).toEqual({
    input: {
      rowValues: ["001", false, -5, 7],
      isReady: false,
      nextToken: "002",
      batchId: "--no-json",
    },
    pageLimit: 3,
    help: false,
    confirmed: false,
    dryRun: false,
    idempotencyKey: undefined,
  });
  for (const [args, param] of [
    [["--isReady", "--no-is-ready"], "--is-ready"],
    [["--batch-id=abc", "def"], "--batch-id"],
    [["--all", "--all=2"], "--all"],
    [["-y", "--yes"], "--yes"],
  ] as const) {
    await expect(parseToolArguments(tool, args)).rejects.toMatchObject({
      subtype: "duplicate_argument",
      details: { param },
    });
  }
});

it("a new schema under the same command name takes effect on every parse", async () => {
  const properties = {
    all: { type: "boolean" },
    rowValues: { type: "array", items: { type: "string" } },
  };
  const changed = { ...tool, inputSchema: { type: "object", properties } };
  const args = ["--all", "--row-values=001", "--row-values=0"];
  const [first, second] = await Promise.all(
    [tool, changed].map((t) => parseToolArguments(t, args)),
  );
  expect(first).toMatchObject({ input: { rowValues: ["001", false] }, pageLimit: 50 });
  expect(second?.input).toEqual({ all: true, rowValues: ["001", "0"] });
  expect(second).not.toHaveProperty("pageLimit");
  properties.rowValues.items.type = "integer";
  expect((await parseToolArguments(changed, args)).input.rowValues).toEqual([1, 0]);
});

it("a pending parse binds positional values to the original command definition", async () => {
  const descriptor: ToolDescriptor = {
    ...tool,
    positionalArgs: ["code"],
    inputSchema: { properties: { code: { type: "string" }, amount: { type: "integer" } } },
  };
  const first = parseToolArguments(descriptor, ["001"]);
  descriptor.positionalArgs = ["amount"];
  const second = parseToolArguments(descriptor, ["001"]);
  expect((await first).input).toEqual({ code: "001" });
  expect((await second).input).toEqual({ amount: 1 });
});

it("document controls enforce file limits and read a pipe only for implicit input", async () => {
  let reads = 0;
  const parse = (...args: string[]) =>
    parseToolArguments(
      tool,
      args,
      async () => {
        reads++;
        return ' {"batchId":"pipe"}\n';
      },
      false,
    );
  const dir = mkdtempSync(join(tmpdir(), "ai-kit-argv-"));
  const path = join(dir, "input.json");
  try {
    writeFileSync(path, '{"batchId":"file"}');
    expect((await parse("--input-file", path, "--all=1")).input).toEqual({ batchId: "file" });
    expect((await parse('--input={"batchId":"inline"}')).input).toEqual({ batchId: "inline" });
    expect((await parse("literal")).input).toEqual({ batchId: "literal" });
    expect((await parse("--help", "--input-file", dir)).help).toBe(true);
    await expect(parse("--input-file", path, "--input={}")).rejects.toMatchObject({
      subtype: "conflicting_input",
    });
    await expect(parse("--input-file", path, "--is-ready")).rejects.toMatchObject({
      subtype: "conflicting_input",
    });
    await expect(parse("--input=[]")).rejects.toMatchObject({ subtype: "invalid_json" });
    await expect(parse("--input-file", dir)).rejects.toMatchObject({
      subtype: "invalid_input_file",
    });
    writeFileSync(path, " ".repeat(1024 * 1024 + 1));
    await expect(parse("--input-file", path)).rejects.toMatchObject({
      subtype: "payload_too_large",
    });
    expect(reads).toBe(0);
    expect((await parse("--all")).input).toEqual({ batchId: "pipe" });
    expect(reads).toBe(1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
