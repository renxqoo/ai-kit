import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { createUsersHandler } from "../mock.js";

const root = resolve(import.meta.dir, "../../../..");
type Run = (...args: string[]) => Promise<{ code: number; result: unknown }>;
type CapturedRequest = ReturnType<Request["clone"]>;

async function withApi(check: (run: Run, requests: CapturedRequest[]) => Promise<void>) {
  const handler = createUsersHandler();
  const requests: CapturedRequest[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      requests.push(request.clone());
      return handler(request);
    },
  });
  try {
    await check(async (...args) => {
      const child = Bun.spawn([process.execPath, "run", "--silent", "users", ...args, "--json"], {
        cwd: root,
        env: {
          ...process.env,
          USERS_API_BASE: server.url.origin,
          USERS_API_TOKEN: "example-token",
        },
        stdout: "pipe",
        stderr: "pipe",
        stdin: "ignore",
        timeout: 10000,
      });
      const [code, out, err] = await Promise.all([
        child.exited,
        child.stdout.text(),
        child.stderr.text(),
      ]);
      expect(out + err).not.toContain("example-token");
      return { code, result: JSON.parse(code === 0 ? out : err) };
    }, requests);
  } finally {
    await server.stop(true);
  }
}

test("the users CLI sends REST requests, paginates, patches only changed fields and handles 204/404", async () => {
  await withApi(async (run, requests) => {
    const user = { name: "Grace Hopper", email: "grace@example.com" };
    const created = await run("create", "--name", user.name, "--email", user.email, "--yes");
    const id = "43";
    expect(created).toMatchObject({ code: 0, result: { ok: true, data: { ...user, id } } });
    expect(await requests[0]!.json()).toEqual(user);
    const list = await run("list", "--limit", "1", "--all");
    expect(list.result).toMatchObject({
      data: [{ id: "42" }, { ...user, id }],
      meta: { pagination: { complete: true } },
    });
    expect((await run("update", id, "--name", "Grace", "--yes")).result).toMatchObject({
      data: { ...user, id, name: "Grace" },
    });
    expect(await requests[3]!.json()).toEqual({ name: "Grace" });
    expect((await run("get", id)).result).toMatchObject({ data: { ...user, id, name: "Grace" } });
    expect(await run("delete", id, "--yes")).toMatchObject({
      code: 0,
      result: { ok: true, data: null },
    });
    expect(await run("get", id)).toMatchObject({ result: { ok: false, error: { code: 404 } } });
    expect(requests.map((req) => req.method + " " + new URL(req.url).pathname)).toEqual([
      "POST /users",
      "GET /users",
      "GET /users",
      "PATCH /users/" + id,
      "GET /users/" + id,
      "DELETE /users/" + id,
      "GET /users/" + id,
    ]);
    expect(await requests[5]!.text()).toBe("");
    expect(new URL(requests[2]!.url).searchParams.get("cursor")).toBe("42");
    expect(
      requests.every((req) => req.headers.get("authorization") === "Bearer example-token"),
    ).toBe(true);
  });
}, 15000);

test("list keeps a name filter and follows the cursor returned by the API", async () => {
  await withApi(async (run, requests) => {
    for (const n of [1, 2]) {
      expect(
        (
          await run(
            "create",
            "--name",
            "A & B " + n,
            "--email",
            "person" + n + "@example.com",
            "--yes",
          )
        ).code,
      ).toBe(0);
    }
    const list = await run("list", "--q", "a & b", "--limit", "1", "--all");
    expect(list.result).toMatchObject({ data: [{ name: "A & B 1" }, { name: "A & B 2" }] });
    expect(
      requests.slice(2).map((req) => Object.fromEntries(new URL(req.url).searchParams)),
    ).toEqual([
      { q: "a & b", limit: "1" },
      { q: "a & b", limit: "1", cursor: "43" },
    ]);
  });
}, 15000);

test("missing confirmation, previews and invalid input never contact the API", async () => {
  await withApi(async (run, requests) => {
    for (const cmd of [
      ["create", "--name", "Grace", "--email", "grace@example.com"],
      ["update", "42", "--email", "grace@example.com"],
      ["delete", "42"],
    ]) {
      expect((await run(...cmd)).code).toBe(10);
      const preview = await run(...cmd, "--dry-run");
      expect(preview).toMatchObject({ code: 0, result: { meta: { dryRun: true } } });
      expect(JSON.stringify(preview.result)).not.toContain("grace@example.com");
    }
    expect((await run("update", "42", "--yes")).code).toBe(2);
    expect((await run("create", "--name", "Alice", "--email", "bad", "--yes")).code).toBe(2);
    expect((await run("list", "--limit", "0")).code).toBe(2);
    expect(requests).toHaveLength(0);
  });
}, 15000);
