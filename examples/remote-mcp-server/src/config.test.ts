import { expect, it } from "bun:test";
import { readConfig } from "./config.js";

const production = {
  NODE_ENV: "production",
  AI_KIT_GATEWAY_URL: "https://gateway.example",
  AI_KIT_OAUTH_ISSUER: "https://issuer.example",
  AI_KIT_MCP_RESOURCE: "https://api.example/tenant/mcp",
  AI_KIT_INTROSPECTION_URL: "https://issuer.example/oauth/introspect",
  AI_KIT_CLIENT_ID: "app",
  AI_KIT_CLIENT_SECRET: "do-not-print",
};

it("the server uses the SDK concurrency defaults and honors independent overrides", () => {
  expect(readConfig(production)).toMatchObject({
    runtime: { maxConcurrentInvocations: 512 },
    mcp: { maxConcurrentRequests: 256 },
  });
  expect(
    readConfig({
      ...production,
      AI_KIT_MAX_CONCURRENT_INVOCATIONS: "1024",
      AI_KIT_MCP_MAX_CONCURRENT_REQUESTS: "96",
    }),
  ).toMatchObject({
    runtime: { maxConcurrentInvocations: 1024 },
    mcp: { maxConcurrentRequests: 96 },
  });
});

it("loopback defaults are local only, production requires explicit bindings", () => {
  expect(readConfig({})).toMatchObject({ hostname: "127.0.0.1", mcp: { stateful: false } });
  for (const key of Object.keys(production).filter((key) => key !== "NODE_ENV")) {
    expect(() => readConfig({ ...production, [key]: undefined })).toThrow(key);
  }
  for (const [key, values] of Object.entries({
    AI_KIT_MCP_STATEFUL: ["1", "yes", "TRUE"],
    AI_KIT_MAX_REQUEST_BYTES: ["0", "4MB", "3.2", "Infinity"],
    AI_KIT_MCP_RESOURCE: [
      "http://localhost/mcp",
      "https://bad.example/api",
      "https://user:do-not-print@api.example/mcp",
    ],
    AI_KIT_TIMEOUT_MS: ["-1", "2147483648"],
    PORT: ["0", "65536"],
    METRICS_PORT: ["3000", "0"],
  }))
    for (const value of values)
      expect(() => readConfig({ ...production, [key]: value })).toThrow(
        "Missing or invalid configuration for " + key,
      );
  const config = readConfig({
    ...production,
    AI_KIT_MCP_STATEFUL: "true",
    AI_KIT_MCP_MAX_REQUEST_BYTES: "4048",
    METRICS_PORT: "9090",
  });
  expect(config.mcp).toMatchObject({
    stateful: true,
    allowedHosts: ["api.example"],
    allowedOrigins: ["https://api.example"],
    maxRequestBytes: 4048,
  });
});
it("the production check uses the real entrypoint without serving, network requests or secret values", async () => {
  for (const valid of [false, true]) {
    const proc = Bun.spawn(
      [process.execPath, new URL("./index.ts", import.meta.url).pathname, "--check-config"],
      {
        env: {
          ...production,
          NODE_ENV: "development",
          AI_KIT_MCP_STATEFUL: "true",
          AI_KIT_GATEWAY_URL: valid
            ? production.AI_KIT_GATEWAY_URL
            : "https://do-not-print:bad@example.test",
        },
        stdout: "pipe",
        stderr: "pipe",
        timeout: 5000,
      },
    );
    const [status, out, err] = await Promise.all([
      proc.exited,
      proc.stdout.text(),
      proc.stderr.text(),
    ]);
    expect(out + err).not.toContain("do-not-print");
    expect(status === 0).toBe(valid);
    expect(out.includes("validated offline")).toBe(valid);
  }
});

it("the example serves an authenticated tool, keeps metrics on loopback and drains on SIGTERM", async () => {
  const audience = "http://127.0.0.1/mcp";
  const gateway = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      switch (new URL(req.url).pathname) {
        case "/oauth/introspect":
          return Response.json({
            active: true,
            sub: "fixture",
            aud: audience,
            scope: "tools.read",
          });
        case "/v1/tools":
          return Response.json({
            version: "1",
            tools: [{ name: "ping", inputSchema: { type: "object" }, policy: { mode: "read" } }],
          });
        case "/v1/tools/ping/invoke":
          return Response.json({ data: { pong: true } });
        default:
          return new Response(null, { status: 404 });
      }
    },
  });
  const child = Bun.spawn([process.execPath, new URL("./index.ts", import.meta.url).pathname], {
    env: {
      NODE_ENV: "development",
      HOST: "127.0.0.1",
      PORT: "0",
      METRICS_PORT: "0",
      AI_KIT_GATEWAY_URL: gateway.url.origin,
      AI_KIT_MCP_RESOURCE: audience,
    },
    stdout: "ignore",
    stderr: "pipe",
    timeout: 8000,
  });
  try {
    let log = "";
    const reader = child.stderr.getReader();
    while (!log.includes("/mcp")) {
      const { value, done } = await reader.read();
      if (done) throw Error(log);
      log += new TextDecoder().decode(value);
    }
    const mcp = log.match(/http:\/\/127\.0\.0\.1:\d+\/mcp/)?.[0];
    const metrics = log.match(/http:\/\/127\.0\.0\.1:\d+\/metrics/)?.[0];
    if (!mcp || !metrics) throw Error(log);
    expect((await fetch(new URL("/healthz", mcp))).status).toBe(200);
    expect((await fetch(new URL("/metrics", mcp))).status).toBe(404);
    const result = await fetch(mcp, {
      method: "POST",
      headers: {
        authorization: "Bearer local-test",
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "ping", arguments: {} },
      }),
    });
    expect(await result.json()).toMatchObject({
      result: { structuredContent: { data: { pong: true } } },
    });
    const output = await (await fetch(metrics)).text();
    expect(output).toContain("ai_kit_invocations_total 1\n");
    expect(output).not.toContain("fixture");
    child.kill("SIGTERM");
    expect(await child.exited).toBe(0);
  } finally {
    if (child.exitCode === null) child.kill("SIGKILL");
    await child.exited;
    await gateway.stop(true);
  }
}, 10000);
