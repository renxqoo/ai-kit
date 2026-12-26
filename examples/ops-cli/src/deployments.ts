import {
  ApiError,
  InternalError,
  PolicyError,
  ValidationError,
} from "@myriosx/toolkit/core/errors";
import type { TransactionalStore } from "@myriosx/toolkit/core/store";
import * as z from "zod";

export const environment = z.enum(["staging", "prod"]);
export const version = z.enum(["v1.0.0", "v1.1.0", "v1.2.0", "v1.3.0-rc.1"]);
type Environment = z.infer<typeof environment>;
type Version = z.infer<typeof version>;

// Local release fixtures. The candidate's health handler runs in process, without a listener.
const ready = () => new Response("ready");
export const releases = {
  "v1.0.0": { notes: "Initial release", health: ready },
  "v1.1.0": { notes: "Add order search", health: ready },
  "v1.2.0": { notes: "Speed up order search", health: ready },
  "v1.3.0-rc.1": {
    notes: "Broken candidate for rollback testing",
    health: () => new Response("index unavailable", { status: 503 }),
  },
} satisfies Record<Version, { notes: string; health(): Response }>;

type Change = {
  action: "deploy" | "rollback";
  env: Environment;
  version?: Version;
  ifRevision?: number;
};

const journal = z.object({
  events: z.array(
    z.object({
      action: z.enum(["deploy", "rollback"]),
      from: version,
      to: version,
      at: z.string(),
      status: z.enum(["succeeded", "rolled_back"]),
      probe: z.string(),
      key: z
        .string()
        .min(1)
        .refine((key) => key === key.trim())
        .optional(),
      request: z.string().optional(),
    }),
  ),
});
type Attempt = z.infer<typeof journal>["events"][number];

// One journal per environment. Rebuild the active chain so that a rollback consumes
// the old deployment instead of making the next rollback flip back to it.
function snapshot(raw: unknown) {
  const parsed = journal.safeParse(raw ?? { events: [] });
  const invalid = () =>
    new InternalError({ subtype: "invalid_journal", message: "Invalid local deployment history" });
  if (!parsed.success) throw invalid();
  const stack: Version[] = ["v1.0.0"];
  for (const event of parsed.data.events) {
    if (event.from !== stack.at(-1) || event.from === event.to) throw invalid();
    if (event.status === "rolled_back") continue;
    if (event.action === "deploy") stack.push(event.to);
    else {
      const index = stack.lastIndexOf(event.to);
      if (index < 0) throw invalid();
      stack.length = index + 1;
    }
  }
  return {
    events: parsed.data.events,
    stack,
    active: stack.at(-1)!,
    revision: parsed.data.events.length,
  };
}

function plan(state: ReturnType<typeof snapshot>, change: Change) {
  const { action, env, version, ifRevision } = change;
  const { active: from, stack, revision } = state;
  if (ifRevision !== undefined && ifRevision !== revision) {
    throw new PolicyError({
      subtype: "stale_plan",
      message: `${env} is at revision ${revision}. Preview the change again.`,
    });
  }
  const to = version ?? (action === "rollback" ? stack.at(-2) : undefined);
  if (to === from) {
    throw new ValidationError({
      subtype: "already_active",
      message: `${env} already runs ${from}`,
    });
  }
  if (!to || (action === "rollback" && !stack.includes(to))) {
    throw new ValidationError({
      subtype: "no_rollback_target",
      message: `No matching earlier release on the active ${env} deployment chain`,
      hint: `Inspect ops status --env ${env} or deploy a release from ops release list.`,
    });
  }
  return { action, env, from, to, revision };
}

export function createDeployments(store: TransactionalStore) {
  const read = async (env: Environment) => snapshot(await store.get(env));
  return {
    async status(env: Environment) {
      const { active, stack, revision } = await read(env);
      return {
        env,
        active,
        previous: stack.at(-2) ?? null,
        revision,
        healthy: releases[active].health().ok,
      };
    },
    async history(env: Environment, tail: number) {
      const { events } = await read(env);
      return events
        .slice(-tail)
        .reverse()
        .map(({ at, action, from, to, status, probe }, i) => ({
          revision: events.length - i,
          at,
          action,
          from,
          to,
          status,
          probe,
        }));
    },
    async preview(change: Change) {
      return plan(await read(change.env), change);
    },
    async apply(change: Change, key?: string, signal?: AbortSignal) {
      const { env, action, version, ifRevision } = change;
      const request = JSON.stringify([action, version, ifRevision]);
      const result = await store.transact(
        env,
        async (tx) => {
          const state = snapshot(tx.read());
          const existing = key ? state.events.findIndex((event) => event.key === key) : -1;
          if (existing >= 0) {
            const event = state.events[existing]!;
            if (event.request !== request) {
              throw new PolicyError({
                subtype: "idempotency_conflict",
                message: "This key was used for a different change",
              });
            }
            return { event, revision: existing + 1, replayed: true };
          }

          const { from, to } = plan(state, change);
          const response = releases[to].health();
          const event: Attempt = {
            action,
            from,
            to,
            at: new Date().toISOString(),
            status: response.ok ? "succeeded" : "rolled_back",
            probe: `GET /health ${response.status} ${await response.text()}`,
            ...(key ? { key, request } : {}),
          };
          signal?.throwIfAborted();
          tx.write({ events: [...state.events, event] });
          return { event, revision: state.revision + 1, replayed: false };
        },
        { signal },
      );

      // Report failure only after committing the attempt. The active chain never
      // includes the unhealthy candidate, even when the caller retries.
      const {
        event: { from, to, status, probe },
        revision,
        replayed,
      } = result;
      const data = { action, env, from, to, revision, status, probe, replayed };
      if (status === "rolled_back") {
        throw new ApiError({
          subtype: "health_check_failed",
          message: `${replayed ? "Replayed result · " : ""}Local simulation ${env} #${revision} — ${to} failed (${probe}). Rolled back to ${from}.`,
          details: data,
        });
      }
      return data;
    },
  };
}
