import { expect, it } from "bun:test";
import * as z from "zod";
import {
  AuthenticationError,
  createGatewayInvoker,
  createMemoryStore,
  createRuntime,
  defineTask,
  defineTool,
  PolicyError,
  resolveOutcome,
  runIdempotent,
  waitForTask,
  type TaskSnapshot,
  type ToolDescriptor,
  type ToolExecutionContext,
  type InvocationRecord,
} from "../../index.js";

it("task and tool callbacks retain their instance across preview, execution and polling", async () => {
  class Provider {
    #id = "result";
    get id() {
      return this.#id;
    }
    readonly observed: string[] = [];
    onProgress() {
      this.observed.push(this.#id);
    }
    readonly name = "job";
    readonly policy = { mode: "write", dryRun: true } as const;
    get input() {
      return z.object({ label: z.string() });
    }
    get description() {
      return this.#id;
    }
    executionLimit() {
      return { timeoutMs: this.#id.length * 1000 };
    }
    dryRunPreview() {
      return { data: { preview: this.#id } };
    }
    run() {
      return { data: { id: this.#id } };
    }
    start() {
      return { state: "queued", id: this.#id } as const;
    }
    status() {
      return { state: "succeeded", id: this.#id, data: { value: this.#id } } as const;
    }
    cancel() {
      return { state: "cancelled", id: this.#id } as const;
    }
  }
  const provider = new Provider();
  expect(await waitForTask(provider)).toEqual({ data: { value: "result" } });
  expect(provider.observed).toEqual(["result"]);
  const runtime = createRuntime({ tools: [defineTool(provider), ...defineTask(provider)] });
  const id = "result";
  for (const tool of ["job", "job.start"]) {
    expect((await runtime.describeTool(tool))?.description).toBe(id);
    expect(await runtime.invoke({ tool })).toMatchObject({
      ok: false,
      error: { subtype: "invalid_argument" },
    });
    const input = { label: "demo" };
    expect(await runtime.invoke({ tool, input, dryRun: true })).toMatchObject({
      ok: true,
      data: { preview: id },
      meta: { dryRun: true },
    });
    expect(await runtime.invoke({ tool, input })).toMatchObject({ ok: true, data: { id } });
  }
  for (const [tool, data] of [
    ["job.status", { state: "succeeded", id, data: { value: id } }],
    ["job.wait", { value: id }],
    ["job.cancel", { state: "cancelled", id }],
  ] as const) {
    expect(await runtime.invoke({ tool, input: { id }, confirmed: true })).toMatchObject({
      ok: true,
      data,
    });
  }
});

it("a task family name must be valid before appending the operation", () => {
  for (const name of [undefined, null, true, ["jobs"], "", ".jobs", "a."]) {
    expect(() =>
      defineTask({
        name: name as string,
        input: z.object({}),
        start: () => ({ id: "a", state: "queued" }),
        status: () => ({ id: "a", state: "running" }),
      }),
    ).toThrow(expect.objectContaining({ subtype: "invalid_tool_name" }));
  }
});

it("request, plugin, caller and deadline cancellation each reach an in-flight task HTTP request", async () => {
  for (const stop of ["caller", "deadline", "request", "plugin"] as const) {
    const caller = new AbortController();
    const request = new AbortController();
    const plugin = new AbortController();
    let httpSignal: AbortSignal | undefined;
    const runtime = createRuntime({
      baseUrl: "https://service.example",
      plugins: [{ name: "request", beforeHttp: (req) => ({ ...req, signal: plugin.signal }) }],
      fetch: async (_, init) => {
        httpSignal = init!.signal!;
        if (stop !== "deadline") {
          ({ caller, request, plugin })[stop].abort();
          return Response.json({});
        }
        const signal = httpSignal;
        return new Promise<Response>((_, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      },
      tools: defineTask({
        name: "job",
        input: z.object({}),
        timeoutMs: stop === "deadline" ? 25 : 1000,
        start: () => ({ id: "a", state: "queued" }),
        async status(ctx: ToolExecutionContext, id) {
          await ctx.http.get("/check", { signal: request.signal });
          return { id, state: "succeeded", data: {} };
        },
      }),
    });
    const result = await runtime.invoke({
      tool: "job.wait",
      input: { id: "a" },
      signal: caller.signal,
    });
    expect(result, stop).toMatchObject({
      ok: false,
      error: { subtype: stop === "deadline" ? "task_timeout" : "cancelled" },
    });
    expect(httpSignal?.aborted, stop).toBe(true);
    for (const [name, controller] of Object.entries({ caller, request, plugin })) {
      expect(controller.signal.aborted).toBe(name === stop);
    }
  }
});

it("mapping is opt-in for both REST and gateway envelopes and never guesses business fields", async () => {
  for (const rest of [false, true]) {
    const descriptor: ToolDescriptor = {
      name: "articles.publish",
      source: "remote",
      description: "publish",
      inputSchema: { type: "object" },
      policy: { mode: "write", dryRun: true },
      ...(rest ? { http: { method: "POST", path: "/publish" } } : {}),
    };
    for (const [httpStatus, body, expected] of [
      [200, { ok: false, message: "denied" }, "operation_failed"],
      [202, { id: "42", status: "accepted" }, "task_pending"],
      [200, { ok: true, value: 2 }, "success"],
    ] as const) {
      let calls = 0;
      const options = {
        baseUrl: "https://service.example",
        fetch: async () => {
          calls++;
          return Response.json(body, { status: httpStatus });
        },
      };
      const request = { tool: descriptor.name, descriptor };
      const raw = await createRuntime(options).invoke(request);
      expect(raw).toMatchObject({ ok: true, data: body });
      const runtime = createRuntime({
        ...options,
        invoker: createGatewayInvoker({
          mapResponse: ({ status, data }, tool) => {
            expect(tool.name).toBe(descriptor.name);
            const payload = data as typeof body;
            if (status === 202 && "id" in payload && typeof payload.id === "string")
              return { state: "queued", id: payload.id };
            if ("ok" in payload && payload.ok === false)
              return { state: "failed", message: payload.message };
            return { state: "succeeded", data: payload };
          },
        }),
      });
      const result = await runtime.invoke(request);
      expect(result.ok ? "success" : result.error.subtype).toBe(expected);
      if (httpStatus === 202)
        expect(result).toMatchObject({ ok: false, error: { details: { taskId: "42" } } });
      if (rest)
        expect(await runtime.invoke({ ...request, dryRun: true })).toMatchObject({
          ok: true,
          meta: { dryRun: true },
        });
      expect(calls).toBe(2);
    }
  }
});

it("each pending prefix and terminal state settles exactly once without polling again", async () => {
  for (let length = 0; length <= 3; length++) {
    for (let bits = 0; bits < 2 ** length; bits++) {
      for (const state of ["succeeded", "failed", "cancelled"] as const) {
        const steps: TaskSnapshot[] = Array.from({ length }, (_, i) => ({
          id: "job",
          state: bits & (1 << i) ? "queued" : "running",
        }));
        const terminal: TaskSnapshot =
          state === "succeeded"
            ? { state, id: "job", data: { url: "result" } }
            : state === "failed"
              ? { state, id: "job", message: "rate limited" }
              : { state, id: "job" };
        steps.push(terminal);
        const events: string[] = [];
        let polls = 0;
        const result = waitForTask({
          id: "job",
          intervalMs: 1,
          status: () => steps[polls++]!,
          onProgress: (event) => events.push(event.state),
        });
        if (state === "succeeded")
          await expect(result).resolves.toEqual({ data: { url: "result" } });
        else
          await expect(result).rejects.toMatchObject({
            subtype: state === "failed" ? "operation_failed" : "task_cancelled",
            details: { taskId: "job" },
          });
        expect(polls).toBe(length + 1);
        expect(events).toEqual(
          steps
            .filter(
              (step, i) =>
                step.state !== steps[i - 1]?.state &&
                step.state !== "failed" &&
                step.state !== "cancelled",
            )
            .map((step) => step.state),
        );
      }
    }
  }
});

it("waiting bounds hung providers and ignores late results without cancelling the remote job", async () => {
  for (const action of ["abort", "timeout", "already-aborted"]) {
    const controller = new AbortController();
    const deferred = Promise.withResolvers<TaskSnapshot>();
    const events: unknown[] = [];
    let polls = 0;
    let requestSignal: AbortSignal | undefined;
    if (action === "already-aborted") controller.abort();
    const promise = waitForTask({
      id: "42",
      intervalMs: 1,
      timeoutMs: action === "timeout" ? 15 : 500,
      signal: controller.signal,
      onProgress: (event) => events.push(event),
      status: (_, signal) => {
        polls++;
        requestSignal = signal;
        return deferred.promise;
      },
    });
    if (action === "abort") controller.abort();
    await expect(promise).rejects.toMatchObject({
      subtype: action === "timeout" ? "task_timeout" : "cancelled",
    });
    deferred.resolve({ state: "succeeded", id: "42", data: {} });
    await Promise.resolve();
    expect(events).toEqual([]);
    expect(polls).toBe(action === "already-aborted" ? 0 : 1);
    if (requestSignal) expect(requestSignal.aborted).toBe(true);
  }
});

it("invalid provider outputs, mismatched IDs and out-of-bounds timers cannot complete", async () => {
  for (const value of [
    null,
    {},
    { id: "a", state: "unknown" },
    { id: "b", state: "succeeded", data: {} },
    { id: "a", state: "succeeded", data: 1 },
    ...[NaN, -1, 101].map((progress) => ({ id: "a", state: "running", progress })),
  ]) {
    await expect(
      waitForTask({ id: "a", status: () => value as TaskSnapshot }),
    ).rejects.toMatchObject({ subtype: "invalid_outcome" });
  }
  for (const ms of [0, -1, 0.5, NaN, Infinity, 2 ** 31]) {
    await expect(
      waitForTask({
        id: "a",
        timeoutMs: ms,
        status: () => {
          throw Error("must not run");
        },
      }),
    ).rejects.toMatchObject({ subtype: "invalid_argument" });
  }
});

it("confirmation, previews, cancellation and per-call identity are independent for each task family", async () => {
  let starts = 0,
    cancels = 0;
  for (const name of ["media.image", "media.video", "reports.export"]) {
    const runtime = createRuntime({
      tools: defineTask({
        name,
        input: z.object({ title: z.string() }),
        policy: { mode: "write", confirmation: "required", dryRun: true },
        start: (ctx, input) => {
          starts++;
          return { state: "queued", id: input.title + "-" + ctx.auth!.subject };
        },
        status: (_, id) => ({ id, state: "succeeded", data: { id } }),
        cancel: (_, id) => {
          cancels++;
          return { state: "cancelled", id };
        },
      }),
    });
    const auth = { mode: "local" as const, resolve: async () => ({ subject: name, token: "x" }) };
    const id = "abc-" + name;
    for (const action of ["start", "cancel"]) {
      const req = {
        tool: name + "." + action,
        input: action === "start" ? { title: "abc" } : { id },
        auth,
      };
      expect(await runtime.invoke(req)).toMatchObject({
        ok: false,
        error: { category: "confirmation" },
      });
      expect(await runtime.invoke({ ...req, dryRun: true })).toMatchObject({
        ok: true,
        meta: { dryRun: true },
      });
      expect(await runtime.invoke({ ...req, confirmed: true })).toMatchObject({
        ok: true,
        data: { id, state: action === "start" ? "queued" : "cancelled" },
      });
    }
    expect(await runtime.invoke({ tool: name + ".wait", input: { id }, auth })).toMatchObject({
      ok: true,
      data: { id },
    });
  }
  expect([starts, cancels]).toEqual([3, 3]);
});

it("all 1,875 four-step receipt traces match the last successful writes at capacities 1–3", async () => {
  const actions = [
    { key: "a", fingerprint: "first", fail: false },
    { key: " a ", fingerprint: "second", fail: false },
    { key: "a", fingerprint: "first", fail: true },
    { key: "b", fingerprint: "first", fail: false },
    { key: "c", fingerprint: "first", fail: false },
  ];
  for (const capacity of [1, 2, 3]) {
    for (let trace = 0; trace < actions.length ** 4; trace++) {
      const store = createMemoryStore();
      const history: { key: string; fingerprint: string; revision: number }[] = [];
      let attempts = 0;
      for (let step = 0; step < 4; step++) {
        const { key, fingerprint, fail } =
          actions[Math.floor(trace / actions.length ** step) % actions.length]!;
        const prior = history.slice(-capacity).find((event) => event.key === key.trim());
        const before = attempts;
        const result = runIdempotent(
          { store, key, fingerprint, capacity, scope: ["orders"] },
          () => {
            attempts++;
            if (fail) throw new Error("rejected");
            return { revision: step };
          },
        );
        const label = `capacity ${capacity}, trace ${trace}, step ${step}`;
        if (prior && prior.fingerprint !== fingerprint) {
          await expect(result, label).rejects.toMatchObject({ subtype: "idempotency_conflict" });
        } else if (!prior && fail) {
          await expect(result, label).rejects.toThrow("rejected");
        } else {
          const receipt = await result;
          expect(receipt, label).toEqual({
            replayed: !!prior,
            data: { revision: prior?.revision ?? step },
          });
          receipt.data.revision = -1;
          if (!prior) history.push({ key: key.trim(), fingerprint, revision: step });
        }
        expect(attempts - before, label).toBe(prior ? 0 : 1);
      }
    }
  }
});

it("write receipts serialize across callers, isolate scopes, reject conflicts and bound retention", async () => {
  const store = createMemoryStore();
  let writes = 0;
  const options = {
    store,
    scope: ["tenant", "resource"],
    key: "request",
    fingerprint: "one",
    capacity: 2,
  };
  const write = () => ({ revision: ++writes });
  const results = await Promise.all(
    Array.from({ length: 12 }, () => runIdempotent(options, write)),
  );
  expect(results.filter((r) => !r.replayed)).toHaveLength(1);
  expect(results.every((r) => r.data.revision === 1)).toBe(true);
  await expect(runIdempotent({ ...options, fingerprint: "two" }, write)).rejects.toMatchObject({
    subtype: "idempotency_conflict",
  });
  for (const scope of [["tenant:resource"], ["tenant", "other"], ["other", "resource"]]) {
    expect((await runIdempotent({ ...options, scope }, write)).replayed).toBe(false);
  }
  await expect(
    runIdempotent({ ...options, key: "2" }, () => {
      throw Error("retry");
    }),
  ).rejects.toThrow("retry");
  for (const key of ["2", "3", "request"])
    expect((await runIdempotent({ ...options, key }, write)).replayed).toBe(false);
  expect(writes).toBe(7);
});

it("one sanitized audit record per call, even for rejected, unknown and failed calls", async () => {
  const records: InvocationRecord[] = [];
  const runtime = createRuntime({
    auth: { mode: "local", resolve: async () => ({ subject: "reader", token: "private-token" }) },
    tools: [
      defineTool({
        name: "documents.get",
        input: z.object({ query: z.string() }),
        run: (_, input) =>
          input.query === "fail"
            ? resolveOutcome({ state: "failed", message: "private-message" })
            : { data: { value: "private-output" } },
      }),
    ],
    plugins: [
      {
        name: "audit",
        beforeInvoke: ({ redactedInput }) => {
          if ((redactedInput as { query: string }).query === "deny")
            throw new PolicyError({ subtype: "approval_required", message: "private-approval" });
        },
        onSettled: (record) => {
          records.push(record);
          throw Error("offline");
        },
      },
    ],
  });
  for (const query of ["private-input", "deny", "fail", null]) {
    const result = await runtime.invoke({ tool: "documents.get", input: { query } });
    expect(result.ok).toBe(query === "private-input");
  }
  await runtime.invoke({ tool: "absent" });
  expect(records.map((r) => r.error?.subtype)).toEqual([
    undefined,
    "approval_required",
    "operation_failed",
    "invalid_argument",
    "tool_not_found",
  ]);
  expect(records[0]).toMatchObject({ subject: "reader", channel: "sdk", ok: true });
  expect(JSON.stringify(records)).not.toContain("private-");
});

it("the entire wait, including a 401 refresh, has a single deadline", async () => {
  const hold = Promise.withResolvers<void>();
  let attempts = 0;
  let refreshing: AbortSignal | undefined;
  const runtime = createRuntime({
    auth: {
      mode: "local",
      resolve: async () => ({ subject: "demo", token: "initial" }),
      refresh: async (_, ctx) => {
        refreshing = ctx?.signal;
        await hold.promise;
        return { subject: "demo", token: "next" };
      },
    },
    tools: defineTask({
      name: "job",
      input: z.object({}),
      timeoutMs: 25,
      start: () => ({ state: "queued", id: "a" }),
      status: (_, id) => {
        if (++attempts === 1)
          throw new AuthenticationError({ code: 401, subtype: "expired", message: "expired" });
        return { state: "succeeded", id, data: {} };
      },
    }),
  });
  const result = runtime.invoke({ tool: "job.wait", input: { id: "a" } });
  const rescue = setTimeout(() => hold.resolve(), 150);
  try {
    expect(await result).toMatchObject({ ok: false, error: { subtype: "task_timeout" } });
    expect(refreshing?.aborted).toBe(true);
  } finally {
    clearTimeout(rescue);
    hold.resolve();
  }
  await Bun.sleep(1);
  expect(attempts).toBe(1);
});

it("a timed out poll cancels the default HTTP request", async () => {
  let httpSignal: AbortSignal | undefined;
  const response = Promise.withResolvers<Response>();
  const runtime = createRuntime({
    baseUrl: "https://service.example",
    fetch: async (_, init) => {
      httpSignal = init?.signal ?? undefined;
      return response.promise;
    },
    tools: defineTask({
      name: "job",
      input: z.object({}),
      timeoutMs: 25,
      start: () => ({ state: "queued", id: "a" }),
      status: async (ctx, id) => {
        await ctx.http.get("/job");
        return { state: "succeeded", id, data: {} };
      },
    }),
  });
  try {
    expect(await runtime.invoke({ tool: "job.wait", input: { id: "a" } })).toMatchObject({
      ok: false,
      error: { subtype: "task_timeout" },
    });
    expect(httpSignal?.aborted).toBe(true);
  } finally {
    response.resolve(Response.json({}));
  }
});

it("different UTF-16 requests cannot replay the same receipt", async () => {
  for (const fingerprint of ["\ud800", "\udfff", "a\ud800b"]) {
    const options = { store: createMemoryStore(), scope: ["project"], key: "test", fingerprint };
    await runIdempotent(options, () => ({ value: 1 }));
    await expect(
      runIdempotent({ ...options, fingerprint: fingerprint.toWellFormed() }, () => ({ value: 2 })),
    ).rejects.toMatchObject({ subtype: "idempotency_conflict" });
  }
});

it("a stuck observer cannot hide the result or starve other observers", async () => {
  const hold = Promise.withResolvers<void>();
  let observerSignal: AbortSignal | undefined;
  const observed: string[] = [];
  const runtime = createRuntime({
    tools: [defineTool({ name: "test", run: () => ({ data: { done: true } }) })],
    plugins: [
      {
        name: "slow",
        settleTimeoutMs: 20,
        onSettled: (_, signal) => {
          observerSignal = signal;
          return hold.promise;
        },
      },
      {
        name: "second",
        onSettled: (r) => {
          observed.push(r.tool);
        },
      },
    ],
  });
  const timer = setTimeout(() => hold.resolve(), 150);
  try {
    expect(await runtime.invoke({ tool: "test" })).toMatchObject({
      ok: true,
      data: { done: true },
    });
    expect(observed).toEqual(["test"]);
    expect(observerSignal?.aborted).toBe(true);
  } finally {
    clearTimeout(timer);
    hold.resolve();
  }
});

it("observer failures cannot change a completed operation or restart a poll", async () => {
  for (const failure of ["throw", "reject", "pending"]) {
    const events: string[] = [];
    function notify(channel: string) {
      events.push(channel);
      if (failure === "throw") throw new Error("observer failed");
      if (failure === "reject") return Promise.reject(new Error("observer failed"));
      return new Promise<void>(() => {});
    }
    const runtime = createRuntime({
      baseUrl: "https://provider.example",
      tools: [
        defineTool({
          name: "save",
          policy: { mode: "write" },
          async run(ctx) {
            await ctx.http.post("/save", {});
            ctx.onProgress?.({ id: "x", state: "succeeded" });
            return { data: { saved: true } };
          },
        }),
      ],
      fetch: async () => {
        events.push("commit");
        return Response.json({});
      },
      plugins: [
        {
          name: "audit",
          onSettled({ ok, attempts }) {
            events.push("audit " + ok + " " + attempts);
          },
        },
      ],
    });
    const result = await runtime.invoke({
      tool: "save",
      onHttp: () => notify("http"),
      onProgress: () => notify("progress"),
    });
    expect(result).toMatchObject({ ok: true, data: { saved: true } });
    expect(events).toEqual(["commit", "http", "progress", "audit true 1"]);
    let polls = 0;
    const output = await waitForTask({
      id: "x",
      intervalMs: 1,
      timeoutMs: 1000,
      status: () =>
        ++polls < 3
          ? { id: "x", state: "running", progress: 10 }
          : { id: "x", state: "succeeded", data: { done: true } },
      onProgress(event) {
        const state = event.state;
        event.progress = 90;
        return notify(state);
      },
    });
    expect(output.data).toEqual({ done: true });
    expect(polls).toBe(3);
    expect(events.slice(4)).toEqual(["running", "succeeded"]);
  }
});
