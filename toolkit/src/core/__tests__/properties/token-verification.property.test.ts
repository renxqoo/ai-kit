import { expect, it } from "bun:test";
import {
  ApiError,
  createIntrospectionVerifier,
  createJwksBearerVerifier,
  NetworkError,
} from "../../index.js";
import { forAll } from "../pbt.js";

const ALNUM = "abcdefghijklmnopqrstuvwxyz0123456789";

it("P1 (B1/C3/C4): RFC 8707 expectedResource fails closed on missing/wrong aud and tenants never collide", async () => {
  await forAll({ runs: 60, seed: 101 }, async (rng) => {
    const resource = `https://mcp-${rng.string(ALNUM, 3, 6)}.example.com/mcp`;
    const tenantA = `t_${rng.string(ALNUM, 4, 8)}`;
    const tenantB = `t_${rng.string(ALNUM, 4, 8)}b`;
    const audCase = rng.pick(["missing", "null", "wrong", "match-str", "match-arr"] as const);
    const idCase = rng.pick(["none", "client_id", "sub"] as const);

    const verifier = createIntrospectionVerifier({
      introspectionEndpoint: "https://as.example.com/introspect",
      expectedResource: resource,
      cacheTtlMs: 0,
      fetch: async (_url, init) => {
        const tok = new URLSearchParams(String(init?.body)).get("token");
        const principal = tok === "tokA" ? tenantA : tenantB;
        const body: Record<string, unknown> = { active: true };
        if (audCase === "null") body.aud = null;
        else if (audCase === "wrong") body.aud = "https://other.example.com/mcp";
        else if (audCase === "match-str") body.aud = resource;
        else if (audCase === "match-arr") body.aud = ["https://other.example.com", resource];

        if (idCase === "client_id") body.client_id = principal;
        else if (idCase === "sub") body.sub = principal;
        return Response.json(body);
      },
    });

    const [resA, resB] = await Promise.all([verifier("tokA"), verifier("tokB")]);
    const shouldAccept = (audCase === "match-str" || audCase === "match-arr") && idCase !== "none";

    if (!shouldAccept) {
      expect(resA).toBeNull();
      expect(resB).toBeNull();
    } else {
      expect(resA).not.toBeNull();
      expect(resB).not.toBeNull();
      expect(resA!.subject).not.toBe(resB!.subject);
      expect(resA!.subject).not.toBe("authenticated");
    }
  });
});

it("P7 (H1/H2/R3/M2): verifier decisions, key rotation, invalid responses and pre-aborted lookups", async () => {
  const rsaPair = (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const rsaPub = (await crypto.subtle.exportKey("jwk", rsaPair.publicKey)) as Record<
    string,
    unknown
  >;
  rsaPub.kid = "rsa-k1";
  rsaPub.use = "sig";
  rsaPub.alg = "RS256";

  const ecPair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const ecPub = (await crypto.subtle.exportKey("jwk", ecPair.publicKey)) as Record<string, unknown>;
  ecPub.kid = "ec-k1";
  ecPub.use = "sig";
  ecPub.alg = "ES256";

  const ecPair2 = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const ecPub2 = (await crypto.subtle.exportKey("jwk", ecPair2.publicKey)) as Record<
    string,
    unknown
  >;
  ecPub2.kid = "ec-k2";
  ecPub2.use = "sig";
  ecPub2.alg = "ES256";

  // Decoy keys (wrong alg / wrong crv / wrong use / wrong key_ops) placed BEFORE real keys
  const decoyKeys: Record<string, unknown>[] = [
    { ...rsaPub, kid: undefined, alg: "RS384" },
    { ...rsaPub, kid: undefined, use: "enc" },
    { ...ecPub, kid: undefined, crv: "P-384" },
    { ...ecPub, kid: undefined, key_ops: ["encrypt"] },
  ];

  async function signJwt(
    alg: "RS256" | "ES256",
    privateKey: CryptoKey,
    payload: Record<string, unknown>,
    headerOverride?: Record<string, unknown>,
  ): Promise<string> {
    const h = Buffer.from(JSON.stringify({ alg, typ: "JWT", ...headerOverride })).toString(
      "base64url",
    );
    const p = Buffer.from(JSON.stringify(payload)).toString("base64url");
    const signAlg = alg === "RS256" ? "RSASSA-PKCS1-v1_5" : { name: "ECDSA", hash: "SHA-256" };
    const sig = new Uint8Array(
      await crypto.subtle.sign(signAlg, privateKey, new TextEncoder().encode(`${h}.${p}`)),
    );
    return `${h}.${p}.${Buffer.from(sig).toString("base64url")}`;
  }

  let jwksFetches = 0;
  let activeKeys: Record<string, unknown>[] = [...decoyKeys, rsaPub, ecPub];
  const verifier = createJwksBearerVerifier({
    jwksUri: "https://auth.example/.well-known/jwks.json",
    issuer: "https://auth.example",
    expectedResource: "https://mcp.example/mcp",
    jwksRefreshCooldownMs: 60,
    fetch: async () => {
      jwksFetches++;
      return Response.json({ keys: activeKeys });
    },
  });

  const exp = Math.floor(Date.now() / 1000) + 300;
  const baseClaims = {
    iss: "https://auth.example",
    sub: "user_99",
    aud: "https://mcp.example/mcp",
    scope: "tools.read",
    exp,
  };

  // Valid RS256 (with kid) and valid ES256 (both with kid AND without kid after decoy keys!)
  const validRsa = await signJwt("RS256", rsaPair.privateKey, baseClaims, { kid: "rsa-k1" });
  expect((await verifier(validRsa))?.subject).toBe("user_99");

  const validEcWithKid = await signJwt("ES256", ecPair.privateKey, baseClaims, { kid: "ec-k1" });
  expect((await verifier(validEcWithKid))?.subject).toBe("user_99");

  const validEcNoKid = await signJwt("ES256", ecPair.privateKey, baseClaims);
  expect((await verifier(validEcNoKid))?.subject).toBe("user_99");

  // Multi-key rotation without kid: second P-256 key in JWKS still verifies after first P-256 key fails sig check
  activeKeys = [...decoyKeys, rsaPub, ecPub, ecPub2];
  const validEc2NoKid = await signJwt("ES256", ecPair2.privateKey, baseClaims);
  expect((await verifier(validEc2NoKid))?.subject).toBe("user_99");

  // Malformed / non-object JSON segments & hostile non-string `aud` (e.g. `{"toString":null}`)
  // MUST return null (NEVER throw TypeError -> HTTP 503!) (H1 + R3 High #1)
  const malformedTokens = [
    "bnVsbA.bnVsbA.sig", // null.null.sig
    "MTIz.MTIz.sig", // 123.123.sig
    "W10.W10.sig", // [].[]
    "..",
    "not-a-jwt",
    `${Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url")}.${Buffer.from(JSON.stringify(baseClaims)).toString("base64url")}.sig`,
    `${Buffer.from(JSON.stringify({ alg: "HS256" })).toString("base64url")}.${Buffer.from(JSON.stringify(baseClaims)).toString("base64url")}.sig`,
    `${Buffer.from(JSON.stringify({ alg: "RS256" })).toString("base64url")}.${Buffer.from(JSON.stringify({ ...baseClaims, aud: { toString: null } })).toString("base64url")}.sig`,
    `${Buffer.from(JSON.stringify({ alg: "RS256" })).toString("base64url")}.${Buffer.from(JSON.stringify({ ...baseClaims, aud: [{ toString: null }] })).toString("base64url")}.sig`,
    `${Buffer.from(JSON.stringify({ alg: "RS256" })).toString("base64url")}.${Buffer.from(JSON.stringify({ ...baseClaims, aud: 12345 })).toString("base64url")}.sig`,
  ];
  for (const bad of malformedTokens) {
    expect(await verifier(bad)).toBeNull();
  }

  // Non-numeric / future nbf and non-string kid rejected (H1)
  expect(
    await verifier(
      await signJwt(
        "RS256",
        rsaPair.privateKey,
        { ...baseClaims, nbf: "tomorrow" },
        {
          kid: "rsa-k1",
        },
      ),
    ),
  ).toBeNull();
  expect(
    await verifier(
      await signJwt(
        "RS256",
        rsaPair.privateKey,
        { ...baseClaims, nbf: Math.floor(Date.now() / 1000) + 300 },
        { kid: "rsa-k1" },
      ),
    ),
  ).toBeNull();
  expect(
    await verifier(
      await signJwt("RS256", rsaPair.privateKey, baseClaims, { kid: 123 as unknown as string }),
    ),
  ).toBeNull();

  // Tampered payload, missing aud, expired rejected
  const [h, , s] = validRsa.split(".");
  const tampered = `${h}.${Buffer.from(JSON.stringify({ ...baseClaims, sub: "admin" })).toString("base64url")}.${s}`;
  expect(await verifier(tampered)).toBeNull();
  expect(
    await verifier(
      await signJwt("RS256", rsaPair.privateKey, { iss: "https://auth.example", sub: "u", exp }),
    ),
  ).toBeNull();
  expect(
    await verifier(
      await signJwt("RS256", rsaPair.privateKey, {
        ...baseClaims,
        exp: Math.floor(Date.now() / 1000) - 10,
      }),
    ),
  ).toBeNull();

  // Unknown-kid DoS protection: after cooldown expires, 20 distinct forged unknown kids trigger
  // EXACTLY 1 forced refresh (proving cooldown both expired once and throttled the next 19) (H2)
  await Bun.sleep(70); // ensure cooldown window has elapsed
  const fetchesBeforeFlood = jwksFetches;
  for (let i = 0; i < 20; i++) {
    const forged = await signJwt("RS256", rsaPair.privateKey, baseClaims, {
      kid: `unknown-forged-${i}`,
    });
    expect(await verifier(forged)).toBeNull();
  }
  expect(jwksFetches - fetchesBeforeFlood).toBe(1);

  // Pre-aborted AbortSignal must NOT launch network fetches or leak unhandled rejections (R3 M2)
  const abortedAc = new AbortController();
  abortedAc.abort();
  let abortedIntrospectCalls = 0;
  const abortedIntrospect = createIntrospectionVerifier({
    introspectionEndpoint: "https://as.example/introspect",
    fetch: async () => {
      abortedIntrospectCalls++;
      throw new Error("should not be called");
    },
  });
  await expect(abortedIntrospect("tok", abortedAc.signal)).rejects.toThrow(/cancelled/i);
  expect(abortedIntrospectCalls).toBe(0);

  let abortedJwksCalls = 0;
  const abortedJwks = createJwksBearerVerifier({
    jwksUri: "https://as.example/.well-known/jwks.json",
    issuer: "https://auth.example",
    expectedResource: "https://mcp.example/mcp",
    fetch: async () => {
      abortedJwksCalls++;
      throw new Error("should not be called");
    },
  });
  await expect(abortedJwks(validRsa, abortedAc.signal)).rejects.toThrow(/cancelled/i);
  expect(abortedJwksCalls).toBe(0);

  // Malformed JWKS JSON throws structured ApiError (code 502, retryable) instead of raw SyntaxError (H2)
  const badJwksVerifier = createJwksBearerVerifier({
    jwksUri: "https://broken-jwks.example/.well-known/jwks.json",
    issuer: "https://auth.example",
    expectedResource: "https://mcp.example/mcp",
    fetch: async () => new Response("<html>502 Bad Gateway</html>", { status: 200 }),
  });
  try {
    await badJwksVerifier(validRsa);
    expect.unreachable("Expected bad JWKS JSON to throw ApiError");
  } catch (err) {
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).subtype).toBe("jwks_invalid");
    expect((err as ApiError).code).toBe(502);
  }
});

it("P13 (R9): verifier recovery and response limits", async () => {
  expect(() =>
    createIntrospectionVerifier({ introspectionEndpoint: "http://remote.insecure.example/i" }),
  ).toThrow();
  expect(() =>
    createJwksBearerVerifier({
      jwksUri: "http://remote.insecure.example/jwks",
      issuer: "https://as.example",
    }),
  ).toThrow();
  expect(() =>
    createJwksBearerVerifier({
      jwksUri: "https://as.example/jwks",
      issuer: "http://remote.insecure.example",
    }),
  ).toThrow();

  const ec1 = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const ec2 = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const jwk1 = {
    ...(await crypto.subtle.exportKey("jwk", ec1.publicKey)),
    kid: "k1",
    use: "sig",
    alg: "ES256",
  };
  const jwk2 = {
    ...(await crypto.subtle.exportKey("jwk", ec2.publicKey)),
    kid: "k2",
    use: "sig",
    alg: "ES256",
  };
  const signEc = async (priv: CryptoKey, hdr: Record<string, unknown>) => {
    const h = Buffer.from(JSON.stringify(hdr)).toString("base64url");
    const p = Buffer.from(
      JSON.stringify({
        iss: "https://as-r9.example",
        sub: "alice",
        exp: Math.floor(Date.now() / 1000) + 300,
      }),
    ).toString("base64url");
    const sig = new Uint8Array(
      await crypto.subtle.sign(
        { name: "ECDSA", hash: "SHA-256" },
        priv,
        new TextEncoder().encode(`${h}.${p}`),
      ),
    );
    return `${h}.${p}.${Buffer.from(sig).toString("base64url")}`;
  };
  let jwksCalls = 0;
  const recoveryVerifier = createJwksBearerVerifier({
    jwksUri: "https://as-r9.example/jwks.json",
    issuer: "https://as-r9.example",
    jwksRefreshCooldownMs: 60_000,
    fetch: async () => {
      jwksCalls++;
      if (jwksCalls === 1) return Response.json({ keys: [jwk1] });
      if (jwksCalls === 2) return new Response("unavailable", { status: 503 });
      return Response.json({ keys: [jwk1, jwk2] });
    },
  });
  const jwt1 = await signEc(ec1.privateKey, { alg: "ES256", kid: "k1" });
  const jwt2 = await signEc(ec2.privateKey, { alg: "ES256", kid: "k2" });
  expect((await recoveryVerifier(jwt1))?.subject).toBe("alice");
  // Transient 503 throws (mapped to HTTP 503) and MUST NOT poison cooldown for recovery!
  await expect(recoveryVerifier(jwt2)).rejects.toThrow(ApiError);
  expect((await recoveryVerifier(jwt2))?.subject).toBe("alice");
  // RFC 7515 `crit` extension rejected
  const jwtCrit = await signEc(ec1.privateKey, {
    alg: "ES256",
    kid: "k1",
    crit: ["ext"],
    ext: true,
  });
  expect(await recoveryVerifier(jwtCrit)).toBeNull();

  // Oversized introspection response preserves non-retryable `response_too_large`
  for (const length of [512 * 1024 + 1, 600 * 1024]) {
    const bigIntrospect = createIntrospectionVerifier({
      introspectionEndpoint: "https://as-r9.example/introspect",
      fetch: async () => new Response("x".repeat(length), { status: 200 }),
    });
    try {
      await bigIntrospect("tok");
      expect.unreachable("Expected response_too_large");
    } catch (err) {
      expect(err).toBeInstanceOf(NetworkError);
      expect((err as NetworkError).subtype).toBe("response_too_large");
      expect((err as NetworkError).retryable).toBe(false);
    }
  }
});
