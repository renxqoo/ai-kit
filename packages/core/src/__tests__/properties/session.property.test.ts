import { expect, it } from "bun:test";
import { createMemoryStore, createOAuth21Manager } from "../../index.js";
import { forAll } from "../pbt.js";

it("login, status and renewal agree on the effective scope when the gateway omits it or narrows it", async () => {
  await forAll({ runs: 16, seed: 1413 }, async (rng, index) => {
    const requested = ["orders." + rng.string("abcdef", 2, 6), "items.read"];
    const returned = index % 2 === 0 ? "items.read" : undefined;
    const effective = returned ? [returned] : requested;
    const scopes: (string | null)[] = [];
    const manager = createOAuth21Manager({
      store: createMemoryStore(),
      namespace: "orders",
      scopes: ["default"],
      endpoints: { tokenEndpoint: "https://auth.example/token" },
      fetch: async (_url, init) => {
        scopes.push(new URLSearchParams(String(init?.body)).get("scope"));
        return Response.json({ access_token: "sample" + scopes.length, scope: returned });
      },
    });
    const login = await manager.login({ flow: "client_credentials", scope: requested.join(" ") });
    if (login.status !== "authenticated") throw new Error("expected completed login");
    expect(login.identity.scopes).toEqual(effective);
    expect((await manager.status()).scopes).toEqual(effective);
    const next = await manager.resolver.refresh!(login.identity);
    expect(next?.scopes).toEqual(effective);
    expect(scopes).toEqual([requested.join(" "), effective.join(" ")]);
    expect(await manager.logout()).toEqual({ cleared: true, revoked: false });
    expect(await manager.logout()).toEqual({ cleared: false, revoked: false });
    expect((await manager.status()).authenticated).toBe(false);
  });
});

it("resuming a split device login with a fresh manager keeps the scope of that request", async () => {
  await forAll({ runs: 6, seed: 1414 }, async (rng) => {
    const store = createMemoryStore();
    let issued = 0;
    const manager = () =>
      createOAuth21Manager({
        namespace: "devices",
        store,
        scopes: ["default"],
        endpoints: {
          tokenEndpoint: "https://auth.example/token",
          deviceAuthorizationEndpoint: "https://auth.example/device",
        },
        fetch: async (url) =>
          String(url).endsWith("/device")
            ? Response.json({
                device_code: "pending-" + ++issued,
                user_code: "sample",
                verification_uri: "https://auth.example/verify",
                expires_in: 300,
              })
            : Response.json({ access_token: "sample" }),
      });
    const requested = ["items." + rng.string("abcd", 1, 6), "orders.read"];
    const pending = [];
    for (const scope of requested) {
      const start = await manager().login({ noWait: true, scope });
      if (start.status !== "pending_device_authorization") throw new Error("expected pending");
      pending.push({ deviceCode: start.device.device_code, scope });
    }
    for (const { deviceCode, scope } of pending.reverse()) {
      const result = await manager().login({ deviceCode });
      expect(result).toMatchObject({ status: "authenticated", identity: { scopes: [scope] } });
      expect((await manager().status()).scopes).toEqual([scope]);
    }
  });
});
