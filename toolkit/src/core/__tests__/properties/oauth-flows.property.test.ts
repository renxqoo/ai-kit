import { expect, it } from "bun:test";
import {
  AuthenticationError,
  buildWwwAuthenticateHeader,
  createMemoryStore,
  createOAuth21Manager,
  createRuntime,
  defineTool,
  exitCodeOf,
  NetworkError,
  OAuth21Client,
  startLoopbackCallbackServer,
} from "../../index.js";
import { forAll } from "../pbt.js";

const ALNUM = "abcdefghijklmnopqrstuvwxyz0123456789";

it("P2 (B8/H9): RFC 8414 rejects mismatched issuers & unsafe schemes, and WWW-Authenticate strips CR/LF/CTLs", async () => {
  await forAll({ runs: 40, seed: 202 }, async (rng) => {
    const host = `${rng.string(ALNUM, 4, 8)}.example.com`;
    const expectedIssuer = `https://${host}`;
    const badScheme = rng.pick(["javascript:alert(1)", "file:///etc/passwd", "http://evil.com/t"]);

    // Mismatched issuer always rejected
    const mismatchClient = new OAuth21Client({
      issuer: expectedIssuer,
      fetch: async () =>
        Response.json({
          issuer: `https://other-${host}`,
          token_endpoint: `https://other-${host}/token`,
        }),
    });
    await expect(mismatchClient.discover()).rejects.toThrow(/issuer/i);

    // Unsafe token_endpoint scheme always rejected
    const badEndpointClient = new OAuth21Client({
      issuer: expectedIssuer,
      fetch: async () =>
        Response.json({
          issuer: expectedIssuer,
          token_endpoint: badScheme,
        }),
    });
    await expect(badEndpointClient.discover()).rejects.toThrow();

    // Explicit endpoints override works even when discovery returns 404
    const overrideClient = new OAuth21Client({
      issuer: expectedIssuer,
      endpoints: { tokenEndpoint: `${expectedIssuer}/custom/token` },
      fetch: async () => new Response("Not Found", { status: 404 }),
    });
    const resolved = await overrideClient.resolveEndpoints();
    expect(resolved.tokenEndpoint).toBe(`${expectedIssuer}/custom/token`);

    // WWW-Authenticate header restricts to printable ASCII (strips CR/LF/CTLs/non-Latin1) so `new Headers()` never throws
    const dirty = `a\r\nX-Injected: 1\x00\x1f中文🚀"${rng.string(ALNUM, 2, 5)}`;
    const header = buildWwwAuthenticateHeader(
      `https://${host}/.well-known/oauth-protected-resource`,
      {
        scope: dirty,
        error: dirty,
        errorDescription: dirty,
      },
    );
    for (let i = 0; i < header.length; i++) {
      const c = header.charCodeAt(i);
      expect(c >= 0x20 && c <= 0x7e).toBe(true);
    }
    expect(() => new Headers({ "www-authenticate": header })).not.toThrow();
  });

  // OAuth21Client.discover: concurrent caller abort isolation + immediate post-abort recovery (M2)
  let discFetches = 0;
  const discClient = new OAuth21Client({
    issuer: "https://disc.example.com",
    fetch: async (_url, init) => {
      discFetches++;
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, 25);
        init?.signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(new Error("aborted"));
        });
      });
      return Response.json({
        issuer: "https://disc.example.com",
        token_endpoint: "https://disc.example.com/token",
      });
    },
  });
  const ac1 = new AbortController();
  const d1 = discClient.discover(ac1.signal);
  const d2 = discClient.discover();
  await Bun.sleep(5);
  ac1.abort();
  await expect(d1).rejects.toThrow(/cancelled/i);
  expect((await d2).token_endpoint).toBe("https://disc.example.com/token");
  expect(discFetches).toBe(1);

  // Solo caller aborts -> immediately next caller starts fresh AND a third caller arriving after
  // the aborted entry's `.finally()` still shares the replacement entry (tests controller identity guard)
  let soloFetches = 0;
  const soloClient = new OAuth21Client({
    issuer: "https://solo.example.com",
    fetch: async (_url, init) => {
      soloFetches++;
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, 25);
        init?.signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(new Error("aborted"));
        });
      });
      return Response.json({
        issuer: "https://solo.example.com",
        token_endpoint: "https://solo.example.com/token",
      });
    },
  });
  const acSolo = new AbortController();
  const pSolo1 = soloClient.discover(acSolo.signal);
  await Bun.sleep(2);
  acSolo.abort();
  const pSolo2 = soloClient.discover();
  await expect(pSolo1).rejects.toThrow(/cancelled/i);
  // pSolo1's `.finally()` has now settled; pSolo3 MUST still coalesce onto pSolo2 (not trigger fetch #3)
  const pSolo3 = soloClient.discover();
  const [dSolo2, dSolo3] = await Promise.all([pSolo2, pSolo3]);
  expect(dSolo2.token_endpoint).toBe("https://solo.example.com/token");
  expect(dSolo3.token_endpoint).toBe("https://solo.example.com/token");
  expect(soloFetches).toBe(2);
});

it("P5 (M2): cancelling a refresh waiter leaves other waiters independent", async () => {
  for (const survivors of [1, 2, 5]) {
    let refreshCalls = 0;
    const started = Array.from({ length: 3 }, () => Promise.withResolvers<void>());
    const releases = Array.from({ length: 3 }, () => Promise.withResolvers<void>());
    const sessStore = createMemoryStore();
    const sessMgr = createOAuth21Manager({
      namespace: "sf-abort",
      endpoints: { tokenEndpoint: "https://as.example/token" },
      store: sessStore,
      proactiveRefreshSkewMs: 0,
      fetch: async (_u, init) => {
        const form = new URLSearchParams(String(init?.body));
        if (form.get("grant_type") === "client_credentials") {
          return Response.json({ access_token: "initial_tok", expires_in: 3600 });
        }
        const n = ++refreshCalls;
        const response = releases[n - 1]!;
        started[n - 1]!.resolve();
        init?.signal?.addEventListener("abort", () => response.reject(new Error("aborted")), {
          once: true,
        });
        await response.promise;
        return Response.json({
          access_token: `rotated_${n}`,
          refresh_token: `rt_${n}`,
          expires_in: 3600,
        });
      },
    });
    // Seed a refreshable session directly via store
    const initialAuth = await sessMgr.login({ flow: "client_credentials" });
    if (initialAuth.status !== "authenticated") throw new Error("expected authenticated");
    const seededSession = await sessStore.get<Record<string, unknown>>("oauth:session:sf-abort");
    await sessStore.set("oauth:session:sf-abort", {
      ...seededSession,
      grantFlow: "device",
      refreshToken: "rt_0",
    });
    const failedId = initialAuth.identity;

    // 1. Caller 1 aborts, Caller 2 keeps running and receives rotated_1
    const rAc1 = new AbortController();
    const r1 = sessMgr.resolver.refresh!(failedId, { signal: rAc1.signal });
    const others = Array.from({ length: survivors }, () => sessMgr.resolver.refresh!(failedId));
    await started[0]!.promise;
    rAc1.abort();
    await expect(r1).rejects.toThrow(/cancelled/i);
    releases[0]!.resolve();
    const replies = await Promise.all(others);
    for (const reply of replies) expect(reply?.token).toBe("rotated_1");
    const r2Res = replies[0];
    expect(refreshCalls).toBe(1);

    // 2. Solo caller aborts -> immediate next caller starts fresh refresh AND a third waiter arriving
    // after rSolo1 settles coalesces onto rSolo2 (proves `.finally()` controller identity guard)
    const rAcSolo = new AbortController();
    const rSolo1 = sessMgr.resolver.refresh!(r2Res!, { signal: rAcSolo.signal });
    await started[1]!.promise;
    rAcSolo.abort();
    const rSolo2 = sessMgr.resolver.refresh!(r2Res!);
    await expect(rSolo1).rejects.toThrow(/cancelled/i);
    const rSolo3 = sessMgr.resolver.refresh!(r2Res!);
    await started[2]!.promise;
    releases[2]!.resolve();
    const [rSolo2Res, rSolo3Res] = await Promise.all([rSolo2, rSolo3]);
    expect(rSolo2Res?.token).toBe("rotated_3");
    expect(rSolo3Res?.token).toBe("rotated_3");
    expect(refreshCalls).toBe(3);
  }
});

it("P5 (B13): logout reports missing revocation support", async () => {
  for (const callers of [1, 2, 5]) {
    const store = createMemoryStore();
    const mgr = createOAuth21Manager({
      namespace: "norev",
      endpoints: { tokenEndpoint: "https://as.example/token" },
      store,
      fetch: async () => Response.json({ access_token: "t", expires_in: 60 }),
    });
    await mgr.login({ flow: "client_credentials" });
    const results = await Promise.all(Array.from({ length: callers }, () => mgr.logout()));
    expect(results.filter((result) => result.cleared)).toEqual([{ cleared: true, revoked: false }]);
    expect(results.every((result) => !result.revoked)).toBe(true);
    expect(await store.get("oauth:session:norev")).toBeNull();
  }
});

it("P6 (B8): loopback completes only for the expected state", async () => {
  for (const expectedState of ["expected_secret_state", "state + escaped", "state/value?x=1&y=2"]) {
    const cb = startLoopbackCallbackServer({
      expectedState,
      timeoutMs: 2000,
    });
    try {
      const badResp = await fetch(`${cb.redirectUri}?error=access_denied&state=WRONG_STATE`);
      expect(badResp.status).toBe(400);
      const goodResp = await fetch(
        `${cb.redirectUri}?code=auth_code_99&state=${encodeURIComponent(expectedState)}`,
      );
      expect(goodResp.status).toBe(200);
      expect(await goodResp.text()).toContain("Login succeeded");
      expect(await cb.wait).toEqual({ code: "auth_code_99", state: expectedState });
    } finally {
      cb.close();
    }
  }
});

it("P10 (R2/R13): Local OAuth sessions fail closed on expiry/revocation/abort, token auth errors map to exit 3, and discovery security errors never fall back to overrides", async () => {
  await forAll({ runs: 30, seed: 1010 }, async (rng) => {
    const ns = `p10_${rng.string(ALNUM, 4, 8)}`;
    const expiredOffsetMs = rng.int(1, 300_000);
    const hasRefresh = rng.bool();

    const store = createMemoryStore();
    await store.set(`oauth:session:${ns}`, {
      sessionId: `sess_${rng.string(ALNUM, 4, 6)}`,
      accessToken: `expired_${rng.string(ALNUM, 6, 10)}`,
      ...(hasRefresh ? { refreshToken: `rt_${rng.string(ALNUM, 6, 10)}` } : {}),
      expiresAt: Date.now() - expiredOffsetMs,
      scopes: ["read"],
      grantFlow: "device",
      user: { subject: `u_${rng.string(ALNUM, 3, 6)}` },
      storedAt: Date.now() - expiredOffsetMs - 10_000,
    });

    const mgr = createOAuth21Manager({
      namespace: ns,
      endpoints: { tokenEndpoint: "https://as.example/token" },
      store,
      fetch: async () =>
        Response.json({ error: "invalid_grant", error_description: "revoked" }, { status: 400 }),
    });

    let executed = false;
    const rt = createRuntime({
      tools: [
        defineTool({
          name: "vault.read",
          description: "Protected local tool",
          async run() {
            executed = true;
            return { data: { secret: true } };
          },
        }),
      ],
      auth: mgr.resolver,
    });

    // Expired unrefreshable OR revoked-refresh sessions MUST fail closed (never execute protected local tool)
    const res = await rt.invoke({ tool: "vault.read" });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toBeInstanceOf(AuthenticationError);
    expect(executed).toBe(false);
    if (hasRefresh) {
      expect(await store.get(`oauth:session:${ns}`)).toBeNull();
    }

    // Auth endpoint errors (`invalid_grant`, `invalid_client`, `unauthorized_client`) classify as AuthenticationError (exit 3)
    const oauthErrCode = rng.pick(["invalid_grant", "invalid_client", "unauthorized_client"]);
    const client = new OAuth21Client({
      endpoints: {
        tokenEndpoint: "https://as.example/token",
        deviceAuthorizationEndpoint: "https://as.example/device",
      },
      fetch: async () => Response.json({ error: oauthErrCode }, { status: 400 }),
    });
    for (const call of [
      () =>
        client.exchangeAuthorizationCode({
          code: "c",
          codeVerifier: "v",
          redirectUri: "http://127.0.0.1:9000/cb",
        }),
      () => client.requestDeviceAuthorization({ scope: "read" }),
    ]) {
      try {
        await call();
        expect.unreachable("Expected AuthenticationError");
      } catch (err) {
        expect(err).toBeInstanceOf(AuthenticationError);
        expect(exitCodeOf((err as AuthenticationError).category)).toBe(3);
      }
    }

    // RFC 8414 §3.3 issuer_mismatch & unsafe_oauth_url MUST NOT be masked by explicit endpoint overrides
    const host = `${rng.string(ALNUM, 4, 8)}.example.com`;
    const mixupClient = new OAuth21Client({
      issuer: `https://${host}`,
      endpoints: { tokenEndpoint: `https://${host}/fallback/token` },
      fetch: async () =>
        Response.json({
          issuer: `https://evil-${host}`,
          token_endpoint: `https://evil-${host}/token`,
        }),
    });
    await expect(mixupClient.resolveEndpoints()).rejects.toThrow(/issuer/i);

    const unsafeMetaClient = new OAuth21Client({
      issuer: `https://${host}`,
      endpoints: { tokenEndpoint: `https://${host}/fallback/token` },
      fetch: async () =>
        Response.json({
          issuer: `https://${host}`,
          token_endpoint: `http://evil-${host}/token`,
        }),
    });
    await expect(unsafeMetaClient.resolveEndpoints()).rejects.toThrow(/https/i);
  });

  // Non-expired session within proactive skew whose refresh returns `invalid_grant` clears session & returns null
  const soonStore = createMemoryStore();
  await soonStore.set("oauth:session:p10_soon_revoked", {
    sessionId: "s_soon",
    accessToken: "soon_tok",
    refreshToken: "revoked_rt",
    expiresAt: Date.now() + 5_000,
    scopes: ["read"],
    grantFlow: "device",
    user: { subject: "dave" },
    storedAt: Date.now(),
  });
  const soonMgr = createOAuth21Manager({
    namespace: "p10_soon_revoked",
    endpoints: { tokenEndpoint: "https://as.example/token" },
    store: soonStore,
    fetch: async () => Response.json({ error: "invalid_grant" }, { status: 400 }),
  });
  expect(await soonMgr.resolver.resolve()).toBeNull();
  expect(await soonStore.get("oauth:session:p10_soon_revoked")).toBeNull();

  // Proactive refresh cancellation MUST propagate NetworkError("cancelled") and never run local tools
  const cancelStore = createMemoryStore();
  await cancelStore.set("oauth:session:p10_cancel", {
    sessionId: "s_cancel",
    accessToken: "soon_expiring",
    refreshToken: "rt_cancel",
    expiresAt: Date.now() + 5_000,
    scopes: ["read"],
    grantFlow: "device",
    user: { subject: "carol" },
    storedAt: Date.now(),
  });
  const cancelMgr = createOAuth21Manager({
    namespace: "p10_cancel",
    endpoints: { tokenEndpoint: "https://as.example/token" },
    store: cancelStore,
    fetch: async (_u, init) => {
      await new Promise((resolve, reject) => {
        const t = setTimeout(resolve, 200);
        init?.signal?.addEventListener("abort", () => {
          clearTimeout(t);
          reject(new Error("aborted"));
        });
      });
      return Response.json({ access_token: "fresh", expires_in: 3600 });
    },
  });
  let ranAfterCancel = false;
  const cancelRt = createRuntime({
    tools: [
      defineTool({
        name: "local.op",
        description: "Protected",
        async run() {
          ranAfterCancel = true;
          return { data: { ok: true } };
        },
      }),
    ],
    auth: cancelMgr.resolver,
  });
  const ac = new AbortController();
  setTimeout(() => ac.abort("stop"), 10);
  const cancelledRes = await cancelRt.invoke({ tool: "local.op", signal: ac.signal });
  expect(cancelledRes.ok).toBe(false);
  if (!cancelledRes.ok) {
    expect(cancelledRes.error).toBeInstanceOf(NetworkError);
    expect(cancelledRes.error.subtype).toBe("cancelled");
  }
  expect(ranAfterCancel).toBe(false);
});
