#!/usr/bin/env bun
/**
 * Example 1: Pure Static SDK CLI + Local Stdio MCP.
 * Compiles to a single standalone binary via:
 *   bun compile examples/static-cli/src/index.ts --outfile ./dist/static-cli
 */
import { stdioMcp } from "@myriosx/toolkit/mcp/cli";
import { createCli, defineTool } from "@myriosx/toolkit";
import * as z from "zod";

const greet = defineTool({
  name: "hello.greet",
  description: "Greet a user by name",
  input: z.object({
    name: z.string().min(1).describe("Person to greet"),
    excited: z.boolean().default(false).describe("Add exclamation"),
  }),
  positionalArgs: ["name"],
  examples: [{ name: "Alice", excited: true }],
  async run(_ctx, input) {
    return { data: { greeting: `Hello, ${input.name}${input.excited ? "!" : "."}` } };
  },
});

const createNote = defineTool({
  name: "notes.create",
  description: "Create a note (demonstrates write policy confirmation & dry-run)",
  input: z.object({
    title: z.string().min(1),
    body: z.string().min(1),
  }),
  examples: [{ title: "Weekend", body: "Visit the park" }],
  policy: { mode: "write", confirmation: "required", dryRun: true },
  async run(_ctx, input) {
    return { data: { created: true, title: input.title, length: input.body.length } };
  },
});

const app = createCli({
  mcp: stdioMcp(),
  name: "demo-cli",
  version: "0.1.0",
  description: "Static SDK example exposing CLI + local stdio MCP from one definition",
  tools: [greet, createNote],
});
const { runtime } = app;

if (import.meta.main) {
  await app.run();
}

export { app, runtime };
