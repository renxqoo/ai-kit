import { it, expect } from "bun:test";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  createFileStore,
  createRuntime,
  defineHttpService,
  runIdempotent,
  PolicyError,
} from "../../index.js";

for (const fault of ["disconnect", "timeout", "unavailable"]) {
  it("reopening a receipt after a post-commit " + fault + " recovers one write", async () => {
    const dir = mkdtempSync(join(tmpdir(), "receipt-"));
    let commits = 0,
      calls = 0;
    const server = createServer(async (req, res) => {
      const attempt = ++calls;
      let fingerprint = "";
      for await (const chunk of req) fingerprint += chunk;
      try {
        const result = await runIdempotent(
          {
            store: createFileStore({ dir }),
            scope: ["tenant", "write"],
            key: String(req.headers["idempotency-key"]),
            fingerprint,
          },
          () => ({ sequence: ++commits }),
        );
        if (attempt === 1) {
          if (fault === "disconnect") {
            req.socket.destroy();
            return;
          }
          if (fault === "timeout") return;
          res.writeHead(503).end();
          return;
        }
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(result));
      } catch (error) {
        res.writeHead(error instanceof PolicyError ? 409 : 500).end();
      }
    });
    try {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      if (!address || typeof address === "string") throw Error("Missing loopback port");
      const tools = defineHttpService({
        baseUrl: "http://127.0.0.1:" + address.port,
        operations: {
          write: {
            method: "POST",
            path: "/write",
            inputSchema: { type: "object", properties: { amount: { type: "integer" } } },
            policy: { mode: "write", idempotency: "required" },
          },
        },
      });
      const request = {
        tool: "write",
        confirmed: true,
        idempotencyKey: "receipt-1",
        input: { amount: 1 },
      };
      const first = await createRuntime({ tools, timeoutMs: 500 }).invoke(request);
      expect(first).toMatchObject({
        ok: false,
        error: {
          retryable: false,
          subtype:
            fault === "timeout"
              ? "timeout"
              : fault === "disconnect"
                ? "connection_error"
                : "server_error",
        },
      });
      expect(calls).toBe(1);
      expect(commits).toBe(1);
      const next = createRuntime({ tools });
      const retries = await Promise.all(Array.from({ length: 4 }, () => next.invoke(request)));
      for (const result of retries)
        expect(result).toMatchObject({ ok: true, data: { replayed: true, data: { sequence: 1 } } });
      expect(await next.invoke({ ...request, input: { amount: 2 } })).toMatchObject({
        ok: false,
        error: { code: 409 },
      });
      expect(commits).toBe(1);
    } finally {
      server.closeAllConnections();
      server.close();
      rmSync(dir, { force: true, recursive: true });
    }
  });
}
