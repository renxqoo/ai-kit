import { expect, test } from "bun:test";
import {
  mkdtempSync,
  realpathSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { createMcpClient } from "../../mcp/client.js";

const entry = resolve(import.meta.dir, "../../ai-kit.ts");
const services = [
  {
    name: "profile",
    operations: { get: { method: "GET", path: "/me" }, save: { method: "POST", path: "/write" } },
  },
];
const login = {
  path: "/login",
  body: { user: "{username}", pass: "{password}" },
  tokenPath: "data.access",
  refreshTokenPath: "/data/refresh",
  subjectPath: "data.user",
  expiresInPath: "data.expires",
};

async function fixture(handler: (req: Request, path: string) => Response | Promise<Response>) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ai-kit-login-")));
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (req) => handler(req, new URL(req.url).pathname),
  });
  const config = join(dir, "ai-kit.config.json");
  const baseUrl = server.url.origin;
  const state = join(dir, "state");
  const env = {
    AI_KIT_STATE_DIR: state,
    AI_KIT_TOKEN: "",
    AI_KIT_USERNAME: "",
    AI_KIT_PASSWORD: "",
    AI_KIT_ENV: "",
    TEST_CLIENT_SECRET: "private-client",
    TEST_API_KEY: "private-api",
  };
  async function exec(args: string[], stdin?: string, success = true) {
    const child = Bun.spawn([process.execPath, entry, ...args, "--json"], {
      cwd: dir,
      stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin + "\n"),
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, ...env, AI_KIT_ENV: undefined },
      timeout: 6000,
    });
    const [code, out, err] = await Promise.all([
      child.exited,
      child.stdout.text(),
      child.stderr.text(),
    ]);
    expect(out + err).not.toContain("private-");
    expect(code === 0, out + err).toBe(success);
    const result = JSON.parse(out || err);
    return success ? result.data : result.error;
  }
  return {
    dir,
    baseUrl,
    state,
    config,
    configure(settings: Record<string, unknown>) {
      writeFileSync(config, JSON.stringify({ baseUrl, services, ...settings }));
    },
    exec,
    login: (account: string) =>
      exec(
        ["auth", "login", "--account", account, "--username", account, "--password-stdin"],
        "private-password",
      ),
    mcp: () =>
      createMcpClient({
        command: process.execPath,
        args: [entry, "--config", config, "--no-env", "mcp"],
        env,
        stderr: "ignore",
        timeoutMs: 6000,
      }),
    [Symbol.dispose]() {
      server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("CLI and a running stdio server follow account changes, including pinned calls, isolation and logout", async () => {
  const seen: string[] = [];
  using f = await fixture(async (req, path) => {
    if (path === "/login") {
      const { user, pass } = (await req.json()) as { user: string; pass: string };
      if (pass !== "private-password") return Response.json({ message: pass }, { status: 401 });
      return Response.json({ data: { access: "private-" + user, expires: 3600, user } });
    }
    seen.push(path + " " + req.headers.get("authorization"));
    return Response.json({ ok: true });
  });
  const settings = { login, logout: { path: "/logout" } };
  f.configure({ ...settings, environments: { staging: { ...settings, baseUrl: f.baseUrl } } });
  const client = await f.mcp();
  try {
    const call = () => client.callTool("profile_get", {});
    expect((await call()).isError).toBe(true);
    expect(await f.login("alice")).toMatchObject({
      account: "alice",
      authenticated: true,
      subject: "alice",
      source: "session",
    });
    expect((await call()).isError).not.toBe(true);
    expect(await f.exec(["--env", "staging", "auth", "status"])).toMatchObject({
      authenticated: false,
    });
    await f.login("bob");
    const launch = (await f.exec(["--account", "alice", "mcp", "config", "--client", "cursor"]))
      .mcpServers["ai-kit"];
    expect(launch.args).toEqual([
      entry,
      "--config",
      f.config,
      "--no-env",
      "--account",
      "alice",
      "mcp",
    ]);
    expect((await call()).isError).not.toBe(true);
    await f.exec(["--account", "alice", "profile", "get"]);
    expect(await f.exec(["auth", "list"])).toMatchObject({
      active: "bob",
      accounts: [{ account: "alice" }, { account: "bob" }],
    });
    await f.exec(["auth", "switch", "alice"]);
    expect((await call()).isError).not.toBe(true);
    expect(await f.exec(["auth", "logout"])).toMatchObject({ cleared: true, revoked: true });
    expect((await call()).isError).toBe(true);
    expect(await f.exec(["auth", "status"])).toMatchObject({ authenticated: false });
    expect(await f.exec(["auth", "status", "--account", "bob"])).toMatchObject({
      authenticated: true,
    });
    expect(seen).toEqual([
      "/me Bearer private-alice",
      "/me Bearer private-bob",
      "/me Bearer private-alice",
      "/me Bearer private-alice",
      "/logout Bearer private-alice",
    ]);
    const data = join(f.state, "projects/data");
    for (const file of readdirSync(data)) {
      expect(statSync(join(data, file)).mode & 0o077).toBe(0);
      expect(readFileSync(join(data, file), "utf8")).not.toContain("private-password");
    }
    expect(readFileSync(f.config, "utf8")).not.toContain("private-");
  } finally {
    await client.close();
  }
}, 20000);

test("concurrent CLI/stdio 401s rotate once, do not replay writes and refresh expired credentials only on invocation", async () => {
  let expired = false;
  const rotations: string[] = [];
  const calls: string[] = [];
  let release!: () => void;
  const both = new Promise<void>((resolve) => {
    release = resolve;
  });
  using f = await fixture(async (req, path) => {
    if (path === "/login")
      return Response.json({
        data: {
          access: "private-old",
          refresh: "private-refresh",
          expires: expired ? 0 : 3600,
          user: "a",
        },
      });
    if (path === "/refresh") {
      rotations.push(await req.text());
      return Response.json({
        data: { access: "private-new", expires: 3600, refresh: "private-rotated" },
      });
    }
    const token = req.headers.get("authorization");
    calls.push(path + " " + token);
    if (path === "/write") return new Response("", { status: 401 });
    if (token === "Bearer private-old") {
      if (calls.length === 2) release();
      await Promise.race([both, Bun.sleep(2000)]);
      return new Response("", { status: 401 });
    }
    return Response.json({ ok: true });
  });
  f.configure({ login, refresh: { path: "/refresh" } });
  await f.login("a");
  const client = await f.mcp();
  try {
    const [reply] = await Promise.all([
      client.callTool("profile_get", {}),
      f.exec(["profile", "get"]),
    ]);
    expect(reply.isError).not.toBe(true);
    expect(rotations.map((s) => JSON.parse(s))).toEqual([{ refresh_token: "private-refresh" }]);
    expect(calls).toEqual([
      "/me Bearer private-old",
      "/me Bearer private-old",
      "/me Bearer private-new",
      "/me Bearer private-new",
    ]);
    await f.exec(["profile", "save", "--yes"], undefined, false);
    expect(calls.filter((x) => x.startsWith("/write"))).toHaveLength(1);
    expired = true;
    expect(await f.login("a")).toMatchObject({ authenticated: false, expired: true });
    await f.exec(["tools"]);
    await client.listTools();
    await f.exec(["profile", "save", "--dry-run"]);
    expect((await client.callTool("profile_save", { _dryRun: true })).isError).not.toBe(true);
    expect(rotations).toHaveLength(1);
    await f.exec(["profile", "get"]);
    expect(rotations).toHaveLength(2);
    expect(calls.at(-1)).toBe("/me Bearer private-new");
  } finally {
    await client.close();
  }
}, 20000);

test("Basic, named cookie, form credentials and custom headers use the same project transport", async () => {
  const seen: (string | null)[][] = [];
  const forms: string[] = [];
  using f = await fixture(async (req, path) => {
    if (path === "/session") {
      forms.push(await req.text());
      const headers = new Headers();
      headers.append("set-cookie", "other=ignored; HttpOnly");
      headers.append("set-cookie", "sid=private-cookie; Max-Age=3600; HttpOnly; Path=/");
      return new Response(null, { status: 204, headers });
    }
    seen.push(["cookie", "authorization", "x-auth"].map((name) => req.headers.get(name)));
    return Response.json({ ok: true });
  });
  f.configure({ authType: "basic" });
  await f.login("member");
  await f.exec(["profile", "get"]);
  f.configure({
    authType: "cookie",
    cookieName: "sid",
    login: { path: "/session", encoding: "form" },
  });
  expect(await f.login("member")).toMatchObject({
    authenticated: true,
    authType: "cookie",
    expired: false,
  });
  await f.exec(["profile", "get"]);
  f.configure({
    authType: "custom",
    tokenEnv: "TEST_API_KEY",
    authHeaders: { "X-Auth": "Token {token}" },
  });
  await f.exec(["profile", "get"]);
  await f.exec(["auth", "login", "--token-stdin"], "private-override");
  await f.exec(["profile", "get"]);
  await f.exec(["auth", "logout"]);
  expect(await f.exec(["auth", "status"])).toMatchObject({ source: "environment" });
  expect(forms).toEqual(["username=member&password=private-password"]);
  expect(seen).toEqual([
    [null, "Basic " + Buffer.from("member:private-password").toString("base64"), null],
    ["sid=private-cookie", null, null],
    [null, null, "Token private-api"],
    [null, null, "Token private-override"],
  ]);
}, 15000);

test("OAuth client credentials use the existing manager across CLI and MCP, with revocation", async () => {
  const calls: string[] = [];
  using f = await fixture(async (req, path) => {
    if (path === "/token") {
      calls.push(new URLSearchParams(await req.text()).get("grant_type")!);
      return Response.json({
        access_token: "private-oauth",
        token_type: "Bearer",
        expires_in: 3600,
      });
    }
    if (path === "/revoke") calls.push(new URLSearchParams(await req.text()).get("token")!);
    else calls.push(req.headers.get("authorization")!);
    return Response.json({ ok: true });
  });
  f.configure({
    oauth: {
      clientId: "client",
      clientSecretEnv: "TEST_CLIENT_SECRET",
      flow: "client_credentials",
      endpoints: { tokenEndpoint: f.baseUrl + "/token", revocationEndpoint: f.baseUrl + "/revoke" },
    },
  });
  expect(await f.exec(["auth", "login"])).toMatchObject({
    authenticated: true,
    flow: "client_credentials",
  });
  expect(await f.exec(["auth", "status"])).toMatchObject({
    authenticated: true,
    authType: "oauth",
  });
  const client = await f.mcp();
  try {
    await f.exec(["profile", "get"]);
    expect((await client.callTool("profile_get", {})).isError).not.toBe(true);
    expect(await f.exec(["auth", "logout"])).toMatchObject({ cleared: true, revoked: true });
    expect((await client.callTool("profile_get", {})).isError).toBe(true);
    expect(calls).toEqual([
      "client_credentials",
      "Bearer private-oauth",
      "Bearer private-oauth",
      "private-oauth",
    ]);
  } finally {
    await client.close();
  }
}, 15000);

test("OpenAPI resolves global and operation security, respects public routes and rejects unsupported conjunctions", async () => {
  const calls: (string | null)[][] = [];
  using f = await fixture((req, path) => {
    calls.push([
      path,
      req.headers.get("x-key"),
      new URL(req.url).searchParams.get("secret"),
      req.headers.get("authorization"),
    ]);
    return Response.json({ ok: true });
  });
  const spec = {
    openapi: "3.1.0",
    components: {
      securitySchemes: {
        header: { type: "apiKey", in: "header", name: "X-Key" },
        query: { type: "apiKey", in: "query", name: "secret" },
      },
    },
    security: [{ header: [] }],
    paths: {
      "/one": { get: { operationId: "one" } },
      "/two": { get: { operationId: "two", security: [{ query: [] }] } },
      "/free": { get: { operationId: "free", security: [] } },
      "/both": { get: { operationId: "both", security: [{ header: [], query: [] }] } },
    },
  };
  writeFileSync(join(f.dir, "api.json"), JSON.stringify(spec));
  const configure = (...include: string[]) =>
    f.configure({
      services: [],
      tokenEnv: "TEST_API_KEY",
      openapi: [{ spec: "api.json", include }],
    });
  configure("one", "two", "free");
  for (const name of ["one", "two", "free"]) await f.exec([name]);
  expect(calls).toEqual([
    ["/one", "private-api", null, null],
    ["/two", null, "private-api", null],
    ["/free", null, null, null],
  ]);
  configure("both");
  await f.exec(["both"], undefined, false);
  expect(calls).toHaveLength(3);
}, 10000);

test("device login can resume in a separate CLI and preserve scopes without storing a pending account", async () => {
  const forms: URLSearchParams[] = [];
  using f = await fixture(async (req, path) => {
    forms.push(new URLSearchParams(await req.text()));
    if (path === "/device")
      return Response.json({
        device_code: "device-1",
        user_code: "ABC",
        verification_uri: "https://login.example/activate",
        expires_in: 600,
      });
    return Response.json({ token_type: "Bearer", access_token: "private-device" });
  });
  f.configure({
    oauth: {
      clientId: "demo",
      flow: "device",
      endpoints: {
        deviceAuthorizationEndpoint: f.baseUrl + "/device",
        tokenEndpoint: f.baseUrl + "/token",
      },
    },
  });
  const pending = await f.exec([
    "auth",
    "login",
    "--account",
    "dev",
    "--scope",
    "read write",
    "--no-wait",
  ]);
  expect(pending.user_code).toBe("ABC");
  expect((await f.exec(["auth", "list"])).accounts).toEqual([]);
  await f.exec(["auth", "login", "--account", "dev", "--device-code", pending.device_code]);
  expect(await f.exec(["auth", "status"])).toMatchObject({
    authenticated: true,
    account: "dev",
    scopes: ["read", "write"],
    grantFlow: "device",
  });
  expect(forms[0]?.get("scope")).toBe("read write");
  expect(forms[1]?.get("device_code")).toBe("device-1");
});

test("bad responses cannot replace a session and a refresh cannot change the authenticated principal", async () => {
  let mode = "ok";
  const requests: string[] = [];
  using f = await fixture((_, path) => {
    requests.push(path);
    if (mode === "error") return Response.json({ error: "private-password" }, { status: 400 });
    if (mode === "missing")
      return Response.json({ data: { access: "private-missing", user: "a" } });
    if (mode === "offline") return Response.json({ error: "private-transport" }, { status: 503 });
    return Response.json({
      data: {
        access: "private-session",
        refresh: "private-refresh",
        expires: mode === "ok" ? 0 : 600,
        user: mode === "ok" ? "a" : "b",
      },
    });
  });
  f.configure({ login, refresh: { path: "/refresh" } });
  await f.login("a");
  const args = ["auth", "login", "--username", "a", "--password-stdin"];
  for (const [key, subtype] of [
    ["error", "auth_rejected"],
    ["missing", "invalid_login_response"],
  ] as const) {
    mode = key;
    expect((await f.exec(args, "private-password", false)).subtype).toBe(subtype);
    expect(await f.exec(["auth", "status"])).toMatchObject({
      account: "a",
      subject: "a",
      expired: true,
    });
  }
  // The provider rotates to another already-expired token.
  mode = "ok";
  await f.exec(["profile", "get"], undefined, false);
  mode = "offline";
  await f.exec(["profile", "get"], undefined, false);
  expect(await f.exec(["auth", "status"])).toMatchObject({ source: "session", expired: true });
  mode = "changed";
  await f.exec(["profile", "get"], undefined, false);
  expect(await f.exec(["auth", "status"])).toMatchObject({ source: "none", authenticated: false });
  expect(requests).toEqual(["/login", "/login", "/login", "/refresh", "/refresh", "/refresh"]);
}, 12000);

test("conflicting inputs and unsafe authentication routes fail before network access", async () => {
  let requests = 0;
  using f = await fixture(() => {
    requests++;
    return Response.json({});
  });
  for (const settings of [
    { login: { path: "//example.invalid/login" } },
    { login: { path: "/x/%2e%2e/login" } },
    { login, oauth: { clientId: "demo" } },
    { login, tokenEnv: "TEST_API_KEY" },
    { login: { ...login, expiresAtPath: "time" } },
    { authType: "apiKey", apiKeyHeader: "Host", tokenEnv: "TEST_API_KEY" },
    { authType: "custom", authHeaders: { "X-Key": "literal" } },
  ]) {
    f.configure(settings);
    expect((await f.exec(["auth", "login"], undefined, false)).subtype).toBe("invalid_config");
  }
  f.configure({ login });
  await f.exec(["auth", "login", "--password-stdin", "--token-stdin"], "private-password", false);
  await f.exec(["auth", "login", "--token-stdin"], "private-token", false);
  expect(
    (await f.exec(["auth", "login", "--password-stdin=bad"], "private-password", false)).subtype,
  ).toBe("invalid_boolean");
  await f.exec(["auth", "switch", "absent"], undefined, false);
  expect(requests).toBe(0);
}, 10000);

test("auto-detected OpenAPI credentials stay on the configured target and logout survives a missing spec", async () => {
  const calls: (string | null)[] = [];
  using f = await fixture((req) => {
    calls.push(req.headers.get("X-Spec-Key"));
    return Response.json({});
  });
  const file = join(f.dir, "api.json");
  writeFileSync(
    file,
    JSON.stringify({
      openapi: "3.1.0",
      components: {
        securitySchemes: { key: { type: "apiKey", in: "header", name: "X-Spec-Key" } },
      },
      security: [{ key: [] }],
      paths: { "/me": { get: { operationId: "lookup" } } },
    }),
  );
  const openapi = [{ spec: "api.json", include: ["lookup"] }];
  f.configure({ openapi: [{ ...openapi[0], baseUrl: f.baseUrl + "/other" }] });
  await f.exec(["lookup"], undefined, false);
  f.configure({ openapi, authType: "basic" });
  await f.exec(["lookup"], undefined, false);
  f.configure({ openapi });
  await f.exec(["auth", "login", "--token-stdin"], "private-spec");
  await f.exec(["lookup"]);
  expect(calls).toEqual(["private-spec"]);
  writeFileSync(file, readFileSync(file, "utf8").replace("X-Spec-Key", "X-Replacement"));
  await f.exec(["lookup"], undefined, false);
  expect(calls).toHaveLength(1);
  expect(await f.exec(["auth", "status"])).toMatchObject({ authenticated: false });
  rmSync(file);
  expect(await f.exec(["auth", "logout"])).toMatchObject({ cleared: true });
});

test("registration, login and overlapping revocation keep the newest OAuth account", async () => {
  let registered = false;
  let issued = 0;
  const revoking = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  using f = await fixture(async (req, path) => {
    if (path === "/register") {
      registered = req.headers.get("authorization") === "Bearer private-registration";
      return Response.json({ client_id: "registered", client_secret: "private-client" });
    }
    if (path === "/token") {
      if (
        req.headers.get("authorization") !==
        "Basic " + Buffer.from("registered:private-client").toString("base64")
      )
        return Response.json({ error: "invalid_client" }, { status: 401 });
      issued++;
      return Response.json({ access_token: "private-session-" + issued, token_type: "Bearer" });
    }
    if (path === "/revoke") {
      revoking.resolve();
      await release.promise;
    }
    return Response.json({ ok: true });
  });
  f.configure({
    oauth: {
      flow: "client_credentials",
      endpoints: {
        tokenEndpoint: f.baseUrl + "/token",
        registrationEndpoint: f.baseUrl + "/register",
        revocationEndpoint: f.baseUrl + "/revoke",
      },
    },
  });
  expect(await f.exec(["auth", "register", "--token-stdin"], "private-registration")).toEqual({
    registered: true,
    clientId: "registered",
  });
  expect(registered).toBe(true);
  await f.exec(["auth", "login"]);
  const logout = f.exec(["auth", "logout"]);
  try {
    await Promise.race([
      revoking.promise,
      logout.then(() => {
        throw new Error("Expected revocation");
      }),
    ]);
    await f.exec(["auth", "login"]);
  } finally {
    release.resolve();
    await logout;
  }
  expect(issued).toBe(2);
  expect((await f.exec(["auth", "list"])).accounts).toMatchObject([
    { account: "default", authenticated: true },
  ]);
}, 15000);
