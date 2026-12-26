#!/usr/bin/env bun
import { stdioMcp } from "@myriosx/toolkit/mcp/cli";
import { join } from "node:path";
import { createCli, defineTask, defineTool, resolveOutcome } from "@myriosx/toolkit/cli";
import { PolicyError } from "@myriosx/toolkit/core/errors";
import { runIdempotent } from "@myriosx/toolkit/core/runtime";
import { createFileStore } from "@myriosx/toolkit/core/store-local";
import { z } from "zod";
import { demoJobs } from "./jobs.js";
import { text } from "./text.js";

const dir = join(process.env.AI_KIT_DEMO_DIR || "~/.ai-kit", "services-demo");
const store = createFileStore({ dir });
const write = { mode: "write", confirmation: "required", dryRun: true } as const;

// Only this CMS considers an HTTP 200 with ok=false a rejected publication.
const publish = defineTool({
  name: "articles.publish",
  description: "Simulate publishing an approved article",
  input: z.strictObject({ slug: z.string().min(1) }),
  positionalArgs: ["slug"],
  policy: write,
  run: (_, { slug }) => {
    const response =
      slug === "draft"
        ? ({ ok: false, reason: "Editorial approval missing" } as const)
        : ({ ok: true, slug } as const);
    return resolveOutcome(
      response.ok
        ? { state: "succeeded", data: { published: response.slug } }
        : { state: "failed", message: response.reason },
    );
  },
});

// The receipt contains only an asset reference. The fingerprint covers the input.
const image = defineTool({
  name: "images.generate",
  description: "Return a simulated image asset reference",
  input: z.strictObject({ prompt: z.string().min(1) }),
  positionalArgs: ["prompt"],
  policy: { ...write, idempotency: "required", sensitiveFields: ["/prompt"] },
  async run(ctx, { prompt }) {
    const result = await runIdempotent(
      {
        store,
        scope: ["images.generate", ctx.auth?.subject ?? "demo-user"],
        key: ctx.idempotencyKey!,
        fingerprint: prompt,
        signal: ctx.signal,
      },
      () => ({ asset: "demo://images/" + crypto.randomUUID() }),
    );
    return { data: result.data, meta: { replayed: result.replayed } };
  },
});

const video = demoJobs(store, "videos");
const reports = demoJobs(store, "reports");
const tools = [
  ...text,
  publish,
  image,
  ...defineTask({
    name: "videos",
    description: "Submit a simulated video render",
    input: z.strictObject({ prompt: z.string().min(1) }),
    positionalArgs: ["prompt"],
    policy: { ...write, sensitiveFields: ["/prompt"] },
    intervalMs: 250,
    start: (_, input) => video.submit("mp4", input.prompt === "fail"),
    status: (_, id) => video.status(id),
    cancel: (_, id) => video.cancel(id),
  }),
  ...defineTask({
    name: "reports",
    description: "Submit a simulated tenant export",
    input: z.strictObject({ format: z.enum(["csv", "json"]) }),
    policy: write,
    intervalMs: 250,
    start: (_, input) => reports.submit(input.format, false),
    status: (_, id) => reports.status(id),
  }),
];

await createCli({
  mcp: stdioMcp(),
  name: "services",
  version: "0.1.0",
  description: "Local text utilities and simulated services. No external requests.",
  tools,
  plugins: [
    {
      name: "workspace",
      beforeInvoke(event) {
        if (
          process.env.DEMO_READ_ONLY === "1" &&
          event.tool.policy.mode === "write" &&
          !event.dryRun
        ) {
          throw new PolicyError({
            subtype: "read_only",
            message: "This demo workspace is read-only",
          });
        }
      },
      async onSettled(record) {
        if (process.env.DEMO_AUDIT === "1") await store.set("audit-" + record.traceId, record);
      },
    },
  ],
}).run();
