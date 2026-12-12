import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import { createDemoCli } from "./cli.js";
import { runFullE2eDemo } from "./demo.js";
import { startMockGateway } from "./mock-gateway.js";

describe("@ai-kit/example-full-e2e-demo", () => {
  it("runs complete OAuth 2.1 login, dynamic tool listing, content fetching, 401 refresh, hot tool toggle, Remote HTTP MCP, and logout end-to-end", async () => {
    await expect(runFullE2eDemo({ silent: true })).resolves.toBeUndefined();
  });

  it("supports interactive OAuth 2.1 Authorization Code + PKCE S256 browser flow (Bob viewer isolation)", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "ai-kit-pkce-e2e-"));
    const gateway = await startMockGateway({ hostname: "127.0.0.1", port: 0 });
    const { authManager, runtime } = createDemoCli({
      gatewayUrl: gateway.baseUrl,
      stateDir,
    });

    try {
      // Plain `login()` without specifying `flow` defaults directly to OAuth 2.1 PKCE S256
      const loginResult = await authManager.login({
        onBrowserUrl(authorizeUrl) {
          // Simulate user opening the authorization URL, choosing Bob, and approving
          void (async () => {
            const pageRes = await fetch(authorizeUrl);
            expect(pageRes.status).toBe(200);
            const parsed = new URL(authorizeUrl);
            const approveForm = new URLSearchParams({
              redirect_uri: parsed.searchParams.get("redirect_uri") ?? "",
              state: parsed.searchParams.get("state") ?? "",
              code_challenge: parsed.searchParams.get("code_challenge") ?? "",
              client_id: parsed.searchParams.get("client_id") ?? "",
              scope: parsed.searchParams.get("scope") ?? "",
              resource: parsed.searchParams.get("resource") ?? "",
              account: "bob",
            });
            const approveRes = await fetch(`${gateway.baseUrl}/oauth/authorize/approve`, {
              method: "POST",
              headers: { "content-type": "application/x-www-form-urlencoded" },
              body: approveForm.toString(),
              redirect: "manual",
            });
            expect(approveRes.status).toBe(302);
            const callbackUrl = approveRes.headers.get("location");
            expect(callbackUrl).toBeTruthy();
            const cbRes = await fetch(callbackUrl!);
            expect(cbRes.status).toBe(200);
          })();
        },
      });

      expect(loginResult.status).toBe("authenticated");
      if (loginResult.status === "authenticated") {
        expect(loginResult.identity.subject).toBe("bob");
      }

      // Bob receives read-only tools and can fetch doc content, but cannot access admin write tools
      const listed = await runtime.listTools();
      const names = listed.tools.map((t) => t.name);
      expect(names).toContain("docs.list");
      expect(names).toContain("docs.get");
      expect(names).not.toContain("orders.refund");

      const doc = await runtime.invoke({ tool: "docs.get", input: { id: "doc-003" } });
      expect(doc.ok).toBe(true);
      if (doc.ok) {
        expect((doc.data as { id?: string }).id).toBe("doc-003");
      }
    } finally {
      await gateway.stop();
      rmSync(stateDir, { recursive: true, force: true });
    }
  });
});
