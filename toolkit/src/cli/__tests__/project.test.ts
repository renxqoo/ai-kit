import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parse } from "yaml";
import { loadProject } from "../project.js";

const entry = resolve(import.meta.dir, "../../ai-kit.ts");
const spec = `openapi: 3.1.0
paths:
  /users:
    get:
      operationId: listUsers
  /users/{id}:
    get:
      operationId: getUser
      parameters:
        - { name: id, in: path, required: true, schema: {type: integer} }
    delete:
      operationId: deleteUser
      parameters:
        - { name: id, in: path, required: true, schema: {type: integer} }`;

async function project(
  fn: (
    path: string,
    url: string,
    requests: ReturnType<Request["clone"]>[],
    run: (args: string[], stdin?: string) => Promise<{ code: number; out: string; err: string }>,
  ) => Promise<void>,
) {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "ai-kit project ")));
  const requests: ReturnType<Request["clone"]>[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      requests.push(req.clone());
      if (req.url.endsWith("/slow")) return Bun.sleep(150).then(() => Response.json({ ok: true }));
      if (req.method === "POST" || req.method === "PATCH")
        return req.json().then((value) => Response.json(value));
      if (req.url.endsWith("/users")) return Response.json([{ id: 42, name: "Ada" }]);
      return Response.json({ id: 42, name: "Ada" });
    },
  });
  try {
    writeFileSync(join(path, "api.yaml"), spec);
    await fn(path, server.url.origin, requests, async (args, stdin) => {
      const child = Bun.spawn([process.execPath, entry, ...args], {
        cwd: path,
        stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin),
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, AI_KIT_ENV: undefined, DEMO_SECRET: "private-token" },
        timeout: 5000,
      });
      const [code, out, err] = await Promise.all([
        child.exited,
        child.stdout.text(),
        child.stderr.text(),
      ]);
      expect(out + err).not.toContain("private-token");
      return { code, out, err };
    });
  } finally {
    await server.stop(true);
    rmSync(path, { recursive: true, force: true });
  }
}

test("init and add create an explicit stable OpenAPI catalog and reject duplicate imports without modifying it", async () => {
  await project(async (dir, url, requests, run) => {
    const config = join(dir, "ai-kit.config.json");
    const catalog = async () => {
      const result = await run(["tools", "--json"]);
      expect(result.code, result.err).toBe(0);
      return JSON.parse(result.out)
        .data.map((tool: { name: string }) => tool.name)
        .sort();
    };
    expect(await catalog()).toEqual(["add", "doctor", "init"]);
    expect((await run(["init", "--base-url", url])).code).toBe(0);
    expect((await run(["init"])).code).toBe(2);
    expect((await run(["add", "./api.yaml", "--include=listUsers,getUser"])).code).toBe(0);
    expect(await catalog()).toEqual(["add", "doctor", "init", "users.get", "users.list"]);
    const saved = readFileSync(config, "utf8");
    expect(JSON.parse(saved).openapi[0]).toMatchObject({
      spec: "api.yaml",
      include: ["listUsers", "getUser"],
    });
    expect((await run(["add", "./api.yaml"])).code).not.toBe(0);
    expect(readFileSync(config, "utf8")).toBe(saved);
    expect((await run(["users", "delete", "42", "--yes"])).code).toBe(2);
    expect((await run(["doctor"])).code).toBe(0);
    expect(requests).toHaveLength(0);
    expect((await run(["users", "list", "--format=csv", "--fields", "name"])).out).toBe(
      "name\r\nAda\r\n",
    );
    const get = await run(["users", "get", "42", "--verbose"]);
    expect(JSON.parse(get.out).data).toEqual({ id: 42, name: "Ada" });
    expect(get.err).toContain("HTTP GET " + url + " 200");
    expect(get.err).toContain("ms");
    expect(requests.map((req) => req.url)).toEqual([url + "/users", url + "/users/42"]);
  });
}, 15000);

test("environment, credentials and health checks use the selected target, batch input supports files and pipes", async () => {
  await project(async (dir, url, requests, run) => {
    const config = join(dir, "app.yaml");
    writeFileSync(
      config,
      `# keep
environments:
  dev:
    baseUrl: ${url}/v1
    tokenEnv: DEMO_SECRET
    healthPath: /ready
  missing:
    baseUrl: ${url}
    tokenEnv: AI_KIT_TEST_UNSET_TOKEN
resources:
  - name: users
    path: /users
    schema:
      type: object
      properties:
        id: {type: integer}
        name: {type: string, minLength: 1}
        email: {type: string, format: email}
        createdAt: {type: string, readOnly: true}
      required: [id, name, email, createdAt]
services:
  - name: reports
    operations:
      show:
        method: GET
        path: /report
`,
    );
    const flags = ["--config", config, "--env", "dev"];
    expect((await run(["doctor", "--env=wrong", "--config", config])).code).toBe(2);
    expect((await run(["doctor", "--config", config, "--env", "missing"])).code).not.toBe(0);
    expect((await run([...flags, "doctor"])).code).toBe(0);
    expect((await run([...flags, "users", "update", "42", "--yes"])).code).toBe(2);
    expect((await run([...flags, "users", "update", "42", "--created-at=x", "--yes"])).code).toBe(
      2,
    );
    expect(requests).toHaveLength(0);
    expect((await run([...flags, "doctor", "--check"])).code).toBe(0);
    expect((await run(["reports", "show", ...flags])).code).toBe(0);
    expect(requests.map((request) => request.url)).toEqual([url + "/v1/ready", url + "/v1/report"]);
    const users = [
      { name: "Alice", email: "alice@example.com" },
      { name: "Bob", email: "bob@example.com" },
    ];
    writeFileSync(join(dir, "users.json"), JSON.stringify(users));
    const batch = await run([
      ...flags,
      "users",
      "create",
      "--input-file",
      "users.json",
      "--yes",
      "--verbose",
      "--concurrency=2",
    ]);
    expect(JSON.parse(batch.out).data).toEqual(users);
    expect(batch.err).not.toContain("alice@example.com");
    expect(batch.err).not.toContain("/v1");
    const update = await run([...flags, "users", "update", "--yes"], '[{"id":1,"name":"changed"}]');
    expect(JSON.parse(update.out).data).toEqual([{ name: "changed" }]);
    expect(requests[4]?.url).toBe(url + "/v1/users/1");
    expect(
      requests.every((request) => request.headers.get("authorization") === "Bearer private-token"),
    ).toBe(true);
    expect((await run([...flags, "add", "api.yaml", "--name", "people"])).code).toBe(0);
    expect(readFileSync(config, "utf8")).toContain("# keep");
    expect(parse(readFileSync(config, "utf8")).openapi[0].include).toHaveLength(3);
    expect((await run([...flags, "people", "get", "42"])).code).toBe(0);
  });
}, 15000);

test("unknown settings, duplicate keys, unsafe keys and ambiguous environment selections fail closed", () => {
  const dir = mkdtempSync(join(tmpdir(), "ai-kit-invalid"));
  const path = join(dir, "config.yaml");
  try {
    for (const source of [
      "resources: []\nresources: []",
      "__proto__: {}",
      "defaultEnv: typo",
      "extra: true",
      "tokenEnv: DEMO_SECRET",
      "mcp: {name: invalid/name}",
      "mcp: {mode: unknown}",
      "mcp: {adaptiveThreshold: -1}",
      "mcp: {launchArgs: [other]}",
    ]) {
      writeFileSync(path, source);
      expect(() => loadProject(["--config", path])).toThrow();
    }
    expect(() => loadProject(["--env", "dev", "--env=prod"])).toThrow();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("invalid import inputs and oversized updates leave the project usable", async () => {
  await project(async (dir, url, _requests, run) => {
    const path = join(dir, "ai-kit.config.json");
    for (const invalid of [
      "ftp://example.test",
      "https://alice:abc@example.test",
      "https://example.test/?query",
    ]) {
      expect((await run(["init", "--base-url", invalid])).code).toBe(2);
    }
    expect((await run(["init", "--base-url", url])).code).toBe(0);
    const original = readFileSync(path, "utf8");
    for (const args of [["missing.yaml"], ["api.yaml", "--include", "typo"]]) {
      expect((await run(["add", ...args])).code).toBe(2);
      expect(readFileSync(path, "utf8")).toBe(original);
    }
    const source = ("baseUrl: " + url + "\n# ").padEnd(1048575, "a");
    writeFileSync(join(dir, "large.yaml"), source);
    expect((await run(["--config", "large.yaml", "add", "api.yaml"])).code).toBe(2);
    expect(readFileSync(join(dir, "large.yaml"), "utf8")).toBe(source);
  });
}, 15000);

test("an environment business argument cannot redirect a write", async () => {
  await project(async (dir, url, requests, run) => {
    const config = {
      defaultEnv: "dev",
      environments: { dev: { baseUrl: url + "/dev" }, prod: { baseUrl: url + "/prod" } },
      services: [
        {
          name: "ops",
          operations: {
            deploy: {
              method: "POST",
              path: "/deploy",
              inputSchema: {
                type: "object",
                properties: { env: { type: "string" }, config: { type: "string" } },
              },
            },
          },
        },
      ],
    };
    writeFileSync(join(dir, "ai-kit.config.json"), JSON.stringify(config));
    expect((await run(["ops", "deploy", "--help"])).out).toContain("env (via --input)");
    expect((await run(["ops", "deploy", "--env", "prod", "--yes"])).code).toBe(2);
    expect(requests).toHaveLength(0);
    const result = await run([
      "--env",
      "dev",
      "ops",
      "deploy",
      "--input",
      '{"env":"prod"}',
      "--yes",
    ]);
    expect(result.code).toBe(0);
    expect(requests[0]?.url).toBe(url + "/dev/deploy");
    expect(await requests[0]?.json()).toEqual({ env: "prod" });
  });
});

test("init and add expose only imported operations over real stdio, with Runtime validation and write controls", async () => {
  await project(async (dir, url, requests, run) => {
    const { createMcpClient } = await import("../../mcp/client.js");
    expect((await run(["init", "--base-url", url])).code).toBe(0);
    expect((await run(["add", "api.yaml", "--include=getUser,deleteUser"])).code).toBe(0);
    const probe = await run(["mcp", "test", "--json"]);
    expect(probe.code, probe.err).toBe(0);
    expect(JSON.parse(probe.out).data).toEqual({
      connected: true,
      count: 2,
      tools: ["users_get", "users_delete"],
    });
    const config = join(dir, "ai-kit.config.json");
    const before = readFileSync(config, "utf8");
    const launch = JSON.parse((await run(["mcp", "config", "--client", "cursor"])).out).mcpServers[
      "ai-kit"
    ];
    expect(launch.args).toEqual([entry, "--config", config, "--no-env", "mcp"]);
    const client = await createMcpClient({
      ...launch,
      cwd: tmpdir(),
      timeoutMs: 5000,
      stderr: "ignore",
    });
    try {
      expect((await client.listTools()).map((t) => t.name)).toEqual(["users_get", "users_delete"]);
      for (const name of ["init", "add", "doctor", "users_list"]) {
        expect((await client.callTool(name, {})).structuredContent).toMatchObject({
          ok: false,
          error: { subtype: "tool_not_found" },
        });
      }
      expect((await client.callTool("users_get", { id: "42" })).structuredContent).toMatchObject({
        ok: false,
        error: { type: "validation" },
      });
      expect((await client.callTool("users_delete", { id: 42 })).structuredContent).toMatchObject({
        ok: false,
        error: { type: "confirmation" },
      });
      expect(
        (await client.callTool("users_delete", { id: 42, _dryRun: true })).structuredContent,
      ).toMatchObject({ ok: true, meta: { dryRun: true } });
      expect(requests).toHaveLength(0);
      expect((await client.callTool("users_get", { id: 42 })).structuredContent).toMatchObject({
        ok: true,
        tool: "users.get",
        data: { id: 42 },
      });
      expect((await client.callTool("users_delete", { id: 42, _confirm: true })).isError).not.toBe(
        true,
      );
      expect(requests.map((r) => [r.method, r.url, r.headers.get("x-ai-kit-channel")])).toEqual([
        ["GET", url + "/users/42", "mcp-stdio"],
        ["DELETE", url + "/users/42", "mcp-stdio"],
      ]);
    } finally {
      await client.close();
    }
    expect(readFileSync(config, "utf8")).toBe(before);
    expect(JSON.parse((await run(["users", "get", "42"])).out).data).toEqual({
      id: 42,
      name: "Ada",
    });
  });
}, 15000);

test("project launches pin the selected environment and file across desktop installation, discovery and meta calls", async () => {
  await project(async (dir, url, requests, run) => {
    const { createMcpClient } = await import("../../mcp/client.js");
    const config = join(dir, "company api.yaml");
    writeFileSync(
      config,
      `defaultEnv: staging
environments:
  staging:
    baseUrl: ${url}/staging
  dev:
    baseUrl: ${url}/dev
    tokenEnv: DEMO_SECRET
mcp:
  name: company-api
  mode: meta
resources:
  - name: users
    path: /users
    schema:
      type: object
      properties:
        id: {type: integer}
        name: {type: string}
services:
  - name: reports
    operations:
      list: { method: GET, path: /reports }
`,
    );
    const desktop = join(dir, "client.json");
    const manage = (action: string) =>
      run([
        "--env=dev",
        "mcp",
        action,
        "--config",
        "company api.yaml",
        "--client",
        "cursor",
        "--path",
        desktop,
        "--json",
      ]);
    const install = await manage("install");
    expect(install.code, install.err).toBe(0);
    const text = readFileSync(desktop, "utf8");
    expect(text).not.toContain("private-token");
    expect(text).not.toContain("DEMO_SECRET");
    const launch = JSON.parse(text).mcpServers["company-api"];
    expect(launch.args).toEqual([entry, "--config", config, "--env", "dev", "mcp"]);
    expect(JSON.parse((await manage("doctor")).out).data.ready).toBe(true);
    expect(JSON.parse((await manage("test")).out).data.tools).toEqual([
      "search_tools",
      "describe_tool",
      "invoke_tool",
    ]);
    const client = await createMcpClient({
      ...launch,
      env: { AI_KIT_ENV: "staging", DEMO_SECRET: "private-token" },
      cwd: tmpdir(),
      timeoutMs: 5000,
      stderr: "ignore",
    });
    try {
      const search = await client.callTool("search_tools", {});
      expect(search.structuredContent).toMatchObject({ meta: { pagination: { total: 6 } } });
      for (const name of ["init", "add", "doctor"]) {
        expect((await client.callTool("invoke_tool", { name, input: {} })).isError).toBe(true);
      }
      expect(requests).toHaveLength(0);
      for (const [name, input] of [
        ["users.get", { id: 42 }],
        ["reports.list", {}],
      ] as const)
        expect(
          (await client.callTool("invoke_tool", { name, input })).structuredContent,
        ).toMatchObject({ ok: true, tool: name });
      expect(requests.map((request) => request.url)).toEqual([
        url + "/dev/users/42",
        url + "/dev/reports",
      ]);
      expect(requests.every((r) => r.headers.get("authorization") === "Bearer private-token")).toBe(
        true,
      );
    } finally {
      await client.close();
    }
    expect(JSON.parse((await manage("uninstall")).out).data.changed).toBe(true);
    expect(readFileSync(desktop, "utf8")).not.toContain("company-api");
  });
}, 15000);

test("adaptive MCP counts only API tools and direct mode overrides the configured threshold", async () => {
  await project(async (dir, url, requests, run) => {
    expect((await run(["init", "--base-url", url])).code).toBe(0);
    expect((await run(["add", "api.yaml", "--include=getUser"])).code).toBe(0);
    const path = join(dir, "ai-kit.config.json");
    const config = JSON.parse(readFileSync(path, "utf8"));
    for (const [mode, adaptiveThreshold, expected] of [
      ["adaptive", 1, ["users_get"]],
      ["adaptive", 0, ["search_tools", "describe_tool", "invoke_tool"]],
      ["direct", 0, ["users_get"]],
    ] as const) {
      writeFileSync(path, JSON.stringify({ ...config, mcp: { mode, adaptiveThreshold } }));
      const probe = await run(["mcp", "test", "--json"]);
      expect(probe.code, probe.err).toBe(0);
      expect(JSON.parse(probe.out).data.tools).toEqual(expected);
    }
    expect(requests).toHaveLength(0);
  });
}, 15000);

test("MCP project startup rejects empty catalogs without protocol output and keeps help available", async () => {
  await project(async (_dir, _url, requests, run) => {
    const help = await run(["mcp", "--help"]);
    expect(help.code).toBe(0);
    expect(help.out).toContain("mcp");
    for (const args of [["mcp"], ["mcp", "test"]]) {
      const result = await run(args);
      expect(result.code).toBe(2);
      expect(result.out).toBe("");
      expect(JSON.parse(result.err).error.subtype).toBe("invalid_config");
    }
    expect((await run(["init"])).code).toBe(0);
    expect((await run(["mcp"])).code).toBe(2);
    expect(requests).toHaveLength(0);
  });
});

test("generated commands retain the root target under another AI_KIT_ENV and round-trip named defaults", async () => {
  await project(async (dir, url, requests, run) => {
    const { createMcpClient } = await import("../../mcp/client.js");
    const config = {
      baseUrl: url + "/root",
      environments: { prod: { baseUrl: url + "/prod" }, "-dev": { baseUrl: url + "/dev" } },
      services: [{ name: "reports", operations: { list: { method: "GET", path: "/reports" } } }],
    };
    for (const [defaultEnv, target] of [
      [undefined, "root"],
      ["-dev", "dev"],
    ] as const) {
      writeFileSync(join(dir, "ai-kit.config.json"), JSON.stringify({ ...config, defaultEnv }));
      const snippet = await run(["mcp", "config"]);
      expect(snippet.code, snippet.err).toBe(0);
      const launch = JSON.parse(snippet.out).mcpServers["ai-kit"];
      const client = await createMcpClient({
        ...launch,
        env: { AI_KIT_ENV: "prod" },
        cwd: tmpdir(),
        timeoutMs: 5000,
        stderr: "ignore",
      });
      try {
        expect((await client.callTool("reports_list", {})).isError).not.toBe(true);
        expect(requests.at(-1)?.url).toBe(url + "/" + target + "/reports");
      } finally {
        await client.close();
      }
    }
    expect((await run(["--env=prod", "--no-env", "mcp", "config"])).code).toBe(2);
  });
}, 15000);

test("status and uninstall still match the managed launch entry after a spec is removed", async () => {
  await project(async (dir, url, _requests, run) => {
    const path = join(dir, "codex.toml");
    const manage = (action: string) =>
      run(["mcp", action, "--client", "codex", "--path", path, "--json"]);
    expect((await run(["init", "--base-url", url])).code).toBe(0);
    expect((await run(["add", "api.yaml"])).code).toBe(0);
    expect((await manage("install")).code).toBe(0);
    rmSync(join(dir, "api.yaml"));
    expect((await manage("test")).code).toBe(2);
    const status = await manage("status");
    expect(status.code, status.err).toBe(0);
    expect(JSON.parse(status.out).data.clients[0].status).toBe("installed");
    expect(JSON.parse((await manage("uninstall")).out).data.changed).toBe(true);
    expect(readFileSync(path, "utf8")).not.toContain("ai-kit");
  });
}, 15000);

test("project credentials, headers and timeouts apply to health, services, resources, OpenAPI and stdio", async () => {
  await project(async (dir, url, requests, run) => {
    const { createMcpClient } = await import("../../mcp/client.js");
    const path = join(dir, "ai-kit.config.json");
    const target = {
      baseUrl: url,
      tokenEnv: "DEMO_SECRET",
      headers: { "X-Tenant": "north" },
      timeoutMs: 2500,
    };
    const config = {
      ...target,
      authType: "apiKey",
      apiKeyHeader: "X-Customer-Key",
      environments: {
        staging: {
          ...target,
          baseUrl: url + "/v2",
          authType: "query",
          apiKeyQuery: "access_key",
          headers: { "X-Tenant": "west" },
        },
      },
      services: [{ name: "reports", operations: { list: { method: "GET", path: "/reports" } } }],
      resources: [
        {
          name: "people",
          path: "/people",
          schema: {
            type: "object",
            properties: { id: { type: "integer" }, name: { type: "string" } },
          },
        },
      ],
    };
    writeFileSync(path, JSON.stringify(config));
    for (const args of [
      ["add", "api.yaml", "--include=getUser"],
      ["doctor", "--check"],
      ["reports", "list"],
      ["people", "get", "3"],
      ["users", "get", "4"],
    ]) {
      const result = await run(args);
      expect(result.code, result.err).toBe(0);
    }
    expect(requests.map((r) => new URL(r.url).pathname)).toEqual([
      "/health",
      "/reports",
      "/people/3",
      "/users/4",
    ]);
    for (const req of requests) {
      expect(req.headers.get("x-tenant")).toBe("north");
      expect(req.headers.get("x-customer-key")).toBe("private-token");
      expect(req.headers.has("authorization")).toBe(false);
      expect(new URL(req.url).search).toBe("");
    }
    expect((await run(["--env=staging", "doctor", "--check"])).code).toBe(0);
    const launch = JSON.parse((await run(["--env=staging", "mcp", "config"])).out).mcpServers[
      "ai-kit"
    ];
    const client = await createMcpClient({
      ...launch,
      env: { DEMO_SECRET: "private-token" },
      timeoutMs: 5000,
      stderr: "ignore",
    });
    try {
      const reply = await client.callTool("users_get", { id: 5 });
      expect(reply.structuredContent).toMatchObject({ ok: true });
      expect(JSON.stringify(reply)).not.toContain("private-token");
    } finally {
      await client.close();
    }
    expect(requests.slice(4).map((r) => r.url)).toEqual([
      url + "/v2/health?access_key=private-token",
      url + "/v2/users/5?access_key=private-token",
    ]);
    for (const req of requests.slice(4)) {
      expect(req.headers.get("x-tenant")).toBe("west");
      expect(req.headers.has("x-customer-key")).toBe(false);
      expect(req.headers.has("authorization")).toBe(false);
    }
    expect(readFileSync(path, "utf8")).not.toContain("private-token");
  });
}, 15000);

test("project timeouts are defaults and specific operations can override them", async () => {
  await project(async (dir, url, _requests, run) => {
    const path = join(dir, "ai-kit.config.json");
    writeFileSync(
      path,
      JSON.stringify({
        baseUrl: url,
        timeoutMs: 25,
        services: [
          {
            name: "jobs",
            operations: {
              fast: { method: "GET", path: "/slow" },
              slow: { method: "GET", path: "/slow", timeoutMs: 2000 },
            },
          },
        ],
      }),
    );
    const fast = await run(["jobs", "fast", "--json"]);
    expect(fast.code).not.toBe(0);
    expect(JSON.parse(fast.err).error.subtype).toBe("execution_timeout");
    expect((await run(["jobs", "slow"])).code).toBe(0);
  });
});

test("OpenAPI header parameters are an explicit project import option", async () => {
  await project(async (dir, url, requests, run) => {
    writeFileSync(
      join(dir, "with-header.yaml"),
      `openapi: 3.1.0
paths:
  /orders:
    get:
      operationId: listOrders
      parameters:
        - name: X-Revision
          in: header
          required: true
          schema: {type: string}
`,
    );
    expect((await run(["init", "--base-url", url])).code).toBe(0);
    expect((await run(["add", "with-header.yaml"])).code).toBe(2);
    const imported = await run(["add", "with-header.yaml", "--allow-header-params"]);
    expect(imported.code, imported.err).toBe(0);
    const call = await run(["orders", "list", "--input", '{"X-Revision":"2026"}']);
    expect(call.code, call.err).toBe(0);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe(url + "/orders");
    expect(requests[0]?.headers.get("x-revision")).toBe("2026");
  });
});

test("invalid credential and header settings cannot send a request to another target", async () => {
  await project(async (dir, url, requests, run) => {
    const path = join(dir, "ai-kit.config.json");
    const service = { name: "reports", operations: { get: { method: "GET", path: "/report" } } };
    for (const settings of [
      { apiKeyQuery: "key", authType: "bearer" },
      { authType: "query", apiKeyQuery: "" },
      { authType: "apiKey", apiKeyHeader: "bad name" },
      { authType: "apiKey", tokenEnv: undefined },
      { headers: { "X-Test": "bad\nvalue" } },
      { timeoutMs: -1 },
      {
        services: [{ ...service, baseUrl: url + "/unrelated" }],
        headers: { "X-Session": "internal" },
        tokenEnv: undefined,
      },
    ]) {
      writeFileSync(
        path,
        JSON.stringify({ baseUrl: url, tokenEnv: "DEMO_SECRET", services: [service], ...settings }),
      );
      const result = await run(["reports", "get"]);
      expect(result.code, result.err).toBe(2);
      expect(JSON.parse(result.err).error.subtype).toBe("invalid_config");
    }
    expect(requests).toHaveLength(0);
  });
});

test("project imports preserve competing edits and pin only API commands to the selected environment", async () => {
  await project(async (dir, url, requests) => {
    const path = join(dir, "check.json");
    const args = ["--config", path, "--no-env"];
    const source = join(dir, "api.yaml");
    const init = loadProject(args).runtime;
    expect(await init.invoke({ tool: "init", input: { baseUrl: url } })).toMatchObject({
      ok: true,
    });
    const active = loadProject(args).runtime;
    const edit = JSON.stringify({ baseUrl: url, environments: { dev: { baseUrl: url + "/dev" } } });
    writeFileSync(path, edit);
    const input = { spec: source, include: "listUsers,getUser" };
    expect(await active.invoke({ tool: "add", input })).toMatchObject({
      ok: false,
      error: { subtype: "invalid_config" },
    });
    expect(readFileSync(path, "utf8")).toBe(edit);
    const fresh = loadProject(args).runtime;
    expect(await fresh.invoke({ tool: "add", input })).toMatchObject({
      ok: true,
      data: { include: ["listUsers", "getUser"] },
    });
    const saved = readFileSync(path, "utf8");
    for (const include of ["listUsers", "unknown", "getUser,getUser"]) {
      expect(
        await loadProject(args).runtime.invoke({ tool: "add", input: { ...input, include } }),
      ).toMatchObject({ ok: false, error: { subtype: "invalid_config" } });
      expect(readFileSync(path, "utf8")).toBe(saved);
    }
    for (const selection of [["--no-env"], ["--env", "dev"]]) {
      const options = ["--config", path, ...selection];
      const cli = loadProject(options).runtime;
      const mcp = loadProject([...options, "mcp"]);
      expect(mcp.mcp?.launchArgs).toEqual(options);
      expect((await mcp.runtime.listTools()).tools.map((t) => t.name)).toEqual([
        "users.list",
        "users.get",
      ]);
      const expected = selection.length === 1 ? url : url + "/dev";
      expect(await cli.invoke({ tool: "doctor", input: { check: true } })).toMatchObject({
        ok: true,
        data: { tools: 2, checks: [{ url: expected + "/health", status: 200 }] },
      });
      expect(await mcp.runtime.invoke({ tool: "users.get", input: { id: 42 } })).toMatchObject({
        ok: true,
      });
      expect(requests.splice(0).map((r) => r.url)).toEqual([
        expected + "/health",
        expected + "/users/42",
      ]);
    }
  });
});

test("public calls and write previews are independent of operation order and optional identity", async () => {
  await project(async (dir, url, requests) => {
    const config = join(dir, "check.json");
    const spec = "ops.json";
    for (const security of [[], [{}, { key: [] }], [{ key: [] }, {}]]) {
      const paths = {
        "/public": { get: { operationId: "browse", security } },
        "/save": { post: { operationId: "save" } },
      };
      for (const reverse of [true, false]) {
        const operations = Object.entries(paths);
        const include = ["browse", "save"];
        if (reverse) {
          operations.reverse();
          include.reverse();
        }
        writeFileSync(
          join(dir, spec),
          JSON.stringify({
            openapi: "3.1.0",
            components: {
              securitySchemes: { key: { type: "apiKey", in: "header", name: "X-Key" } },
            },
            security: [{ key: [] }],
            paths: Object.fromEntries(operations),
          }),
        );
        writeFileSync(config, JSON.stringify({ baseUrl: url, openapi: [{ spec, include }] }));
        const rt = loadProject(["--config", config, "--no-env"]).runtime;
        expect((await rt.listTools()).tools.map((t) => t.name)).toContain("browse");
        expect(await rt.invoke({ tool: "browse" })).toMatchObject({ ok: true });
        expect(await rt.invoke({ tool: "save", dryRun: true })).toMatchObject({ ok: true });
        expect(requests.splice(0).map((r) => [r.method, r.url])).toEqual([
          ["GET", url + "/public"],
        ]);
      }
    }
  });
});
