import { createCli, defineTool } from "@myriosx/toolkit/cli";
import type { TransactionalStore } from "@myriosx/toolkit/core/store";
import * as z from "zod";
import { createDeployments, environment, releases, version } from "./deployments.js";

const target = {
  env: environment.describe("Local simulation only"),
  ifRevision: z.int().nonnegative().optional().describe("Require this revision from the preview"),
};
const history = z.strictObject({ env: environment, tail: z.int().min(1).max(100).default(10) });
const policy = {
  mode: "write",
  dryRun: true,
  confirmation: "required",
  idempotency: "optional",
} as const;

function renderChange(value: unknown, meta?: Record<string, unknown>) {
  const { action, env, from, to, revision, probe, replayed } = value as Record<string, unknown>;
  const title = `Local simulation · ${env} · ${action} ${from} → ${to}`;
  if (meta?.dryRun) {
    const command = Bun.isStandaloneExecutable
      ? Bun.$.escape(process.execPath)
      : process.env.npm_lifecycle_event === "ops"
        ? "bun run ops"
        : `bun ${Bun.$.escape(Bun.main)}`;
    return `Preview · ${title}\nAfter review, run in the same environment\n  ${command} ${action} ${to} --env ${env} --if-revision ${revision} --yes`;
  }
  return `${title}\n${replayed ? "Replayed result" : "Succeeded"} · revision ${revision} · ${probe}`;
}

export function createOpsCli(store: TransactionalStore) {
  const ops = createDeployments(store);
  const releaseInfo = (version: keyof typeof releases) => ({
    version,
    notes: releases[version].notes,
  });
  return createCli({
    name: "ops",
    version: "0.1.0",
    description: "Local deployment simulator. No remote systems or real production access.",
    mcp: false,
    humanFormatters: { deploy: renderChange, rollback: renderChange },
    tools: [
      defineTool({
        name: "release.list",
        description: "List available demo releases",
        run: () => ({ data: version.options.map(releaseInfo) }),
      }),
      defineTool({
        name: "release.info",
        description: "Inspect a release",
        input: z.strictObject({ version }),
        positionalArgs: ["version"],
        run: (_, input) => ({ data: releaseInfo(input.version) }),
      }),
      defineTool({
        name: "status",
        description: "Check active releases, rollback targets and health in the local simulator",
        input: z.strictObject({ env: environment.optional() }),
        run: async (_, { env }) => ({
          data: await Promise.all((env ? [env] : environment.options).map(ops.status)),
        }),
      }),
      defineTool({
        name: "deploy",
        description: "Deploy a local demo release and check its health",
        input: z.strictObject({ ...target, version }),
        positionalArgs: ["version"],
        policy,
        examples: [{ version: "v1.2.0", env: "staging" }],
        usageHint: "Try ops deploy v1.2.0 --env staging --dry-run first.",
        dryRunPreview: async (_, input) => ({
          data: await ops.preview({ action: "deploy", ...input }),
        }),
        run: async (ctx, input) => ({
          data: await ops.apply({ action: "deploy", ...input }, ctx.idempotencyKey, ctx.signal),
        }),
      }),
      defineTool({
        name: "rollback",
        description: "Restore an earlier healthy release in the local simulator",
        input: z.strictObject({
          ...target,
          version: version.optional().describe("Defaults to the previous healthy release"),
        }),
        positionalArgs: ["version"],
        policy,
        examples: [{ env: "staging" }],
        usageHint: "Omit the version to step back once. Try ops rollback --env staging --dry-run.",
        dryRunPreview: async (_, input) => ({
          data: await ops.preview({ action: "rollback", ...input }),
        }),
        run: async (ctx, input) => ({
          data: await ops.apply({ action: "rollback", ...input }, ctx.idempotencyKey, ctx.signal),
        }),
      }),
      defineTool({
        name: "deploy.history",
        description: "List deployment and rollback attempts, newest first",
        input: history,
        run: async (_, { env, tail }) => ({
          data: (await ops.history(env, tail)).map(({ probe: _probe, ...event }) => event),
        }),
      }),
      defineTool({
        name: "logs",
        description: "Show candidate health checks, newest first",
        input: history,
        run: async (_, { env, tail }) => ({
          data: (await ops.history(env, tail)).map(({ revision, at, to, probe }) => ({
            revision,
            at,
            version: to,
            probe,
          })),
        }),
      }),
    ],
  });
}
