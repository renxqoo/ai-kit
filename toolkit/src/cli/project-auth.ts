import { existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
import {
  createOAuth21Manager,
  type LoginOptions,
  type OAuth21Manager,
} from "../core/auth/session.js";
import { createStoredSessionResolver } from "../core/auth/session-resolver.js";
import { newSession, sessionToIdentity } from "../core/auth/session-store.js";
import type { AuthResolver, StoredSession, OAuthTokenResponse } from "../core/auth/types.js";
import { AuthenticationError } from "../core/errors/index.js";
import { storeKeyDigest } from "../core/store/key-digest.js";
import { createFileStore, createKeychainStore } from "../core/store/local.js";
import { basicCredential } from "../core/tool/http-service.js";
import { exchange, missing, transport, type Credentials } from "./auth-endpoint.js";
import { invalidConfig, type ProjectTarget } from "./project-config.js";
import { projectSecurity, type Destination } from "./project-security.js";

type ProjectSession = StoredSession & { policy: string; destination: Destination };

type Accounts = { active?: string; names: string[] };
export type ProjectAuthManager = ReturnType<typeof createProjectAuth>;
export function accountName(name: string) {
  if (!/^[\w][\w.@-]{0,127}$/.test(name)) invalidConfig("Supply a valid account name");
  return name;
}
function checkTarget(t: ProjectTarget) {
  const type = t.authType;
  if (t.oauth && (t.login || t.refresh || t.logout || t.tokenEnv || (type && type !== "oauth")))
    invalidConfig("Use one authentication provider per target");
  if (type === "oauth" && !t.oauth) invalidConfig("Configure oauth for this target");
  for (const endpoint of [t.login, t.refresh]) {
    if (endpoint?.expiresInPath && endpoint.expiresAtPath)
      invalidConfig("Choose one expiry field per endpoint");
  }
  if (t.login && t.tokenEnv) invalidConfig("Choose login or tokenEnv for this target");
  if (type === "basic" && t.tokenEnv)
    invalidConfig("Use usernameEnv and passwordEnv for Basic authentication");
  if (t.logout && !t.login && !type && !t.tokenEnv)
    invalidConfig("Configure authentication before adding a logout endpoint");
  if (type === "basic" && t.login)
    invalidConfig("Basic authentication does not require a login endpoint");
  if (t.refresh && !t.login) invalidConfig("A refresh endpoint requires a login endpoint");
  if (t.apiKeyHeader && type !== "apiKey") invalidConfig("apiKeyHeader requires authType apiKey");
  if (t.apiKeyQuery && type !== "query") invalidConfig("apiKeyQuery requires authType query");
  if (t.cookieName && type !== "cookie") invalidConfig("cookieName requires authType cookie");
  if (type === "custom" && !Object.values(t.authHeaders ?? {}).some((v) => v.includes("{token}")))
    invalidConfig("Custom authentication requires authHeaders with {token}");
  if (t.authHeaders && type !== "custom") invalidConfig("authHeaders requires authType custom");
  if (type && ["apiKey", "query"].includes(type) && !t.tokenEnv && !t.login)
    invalidConfig("Configure tokenEnv or login");
  if ((type || t.tokenEnv || t.headers || t.login || t.oauth) && !t.baseUrl)
    invalidConfig("Credentials and headers require an explicit baseUrl");
}

export function createProjectAuth(
  target: ProjectTarget,
  path: string,
  environment?: string,
  pinned?: string,
) {
  checkTarget(target);
  if (pinned) accountName(pinned);
  const dir = join(process.env.AI_KIT_STATE_DIR || "~/.ai-kit", "projects");
  const store =
    target.authStorage === "keychain" ? createKeychainStore({ dir }) : createFileStore({ dir });
  const scope = storeKeyDigest(
    JSON.stringify([
      existsSync(path) ? realpathSync(path) : path,
      environment ?? null,
      target.baseUrl,
      target.authType,
      target.tokenEnv,
      target.usernameEnv,
      target.passwordEnv,
      target.login?.path,
      target.oauth,
      target.cookieName,
      target.apiKeyHeader,
      target.apiKeyQuery,
      target.authHeaders,
    ]),
  );
  const indexKey = "accounts:" + scope;
  const index = async () => (await store.get<Accounts>(indexKey)) ?? { names: [] };
  const active = async () => pinned ?? (await index()).active ?? "default";
  const sessionKey = (account: string) => "session:" + scope + ":" + account;
  const managers = new Map<string, OAuth21Manager>();
  const resolvers = new Map<string, AuthResolver>();
  const security = projectSecurity(target, environment);
  const { type } = security;
  const accepts = (session: ProjectSession) => session.policy === security.policy();
  function oauth(account: string) {
    let manager = managers.get(account);
    if (manager) return manager;
    const config = target.oauth!;
    const secret = config.clientSecretEnv ? process.env[config.clientSecretEnv] : undefined;
    manager = createOAuth21Manager({
      namespace: scope + ":" + account,
      store,
      issuer: config.issuer ?? (config.endpoints ? undefined : target.baseUrl),
      resource: config.resource ?? target.baseUrl,
      clientId: config.clientId,
      clientSecret: secret,
      scopes: config.scopes,
      endpoints: config.endpoints,
      defaultFlow: config.flow,
      proactiveRefreshSkewMs: target.refreshSkewMs,
      timeoutMs: target.timeoutMs,
    });
    managers.set(account, manager);
    return manager;
  }
  function provider(account: string) {
    if (target.oauth) return oauth(account).resolver;
    let resolver = resolvers.get(account);
    if (!resolver) {
      resolver = createStoredSessionResolver<ProjectSession>({
        accepts,
        store,
        sessionKey: sessionKey(account),
        proactiveRefreshSkewMs: target.refreshSkewMs,
        canRefresh: () => Boolean(target.refresh),
        async renew(current, signal) {
          const result = await exchange(
            security.effective(),
            "refresh",
            { token: current.accessToken, refreshToken: current.refreshToken },
            signal,
          );
          if (result.subject && current.user?.subject && result.subject !== current.user.subject)
            throw new AuthenticationError({
              subtype: "identity_changed",
              message: "Refresh changed the authenticated user",
              retryable: false,
            });
          return result;
        },
      });
      resolvers.set(account, resolver);
    }
    return resolver;
  }
  const username = () => process.env[target.usernameEnv ?? "AI_KIT_USERNAME"];
  const password = () => process.env[target.passwordEnv ?? "AI_KIT_PASSWORD"];
  function environmentToken() {
    if (target.login || target.oauth) return;
    if (type() === "basic") {
      const user = username(),
        pass = password();
      return user && pass ? basicCredential(user, pass) : undefined;
    }
    return process.env[target.tokenEnv ?? "AI_KIT_TOKEN"]?.trim() || undefined;
  }
  async function identity(account: string, signal?: AbortSignal) {
    const stored = await provider(account).resolve({ signal });
    if (stored || account !== "default") return stored;
    const token = environmentToken();
    return token ? { subject: "environment", token } : null;
  }
  const resolver: AuthResolver = {
    mode: "local",
    required: false,
    async resolve(ctx) {
      if (!security.needsIdentity(ctx)) return null;
      return identity(await active(), ctx?.signal);
    },
    async refresh(failed, ctx) {
      if (!failed.sessionId) return null;
      return provider(await active()).refresh?.(failed, ctx) ?? null;
    },
  };
  async function update(name: string, remove = false) {
    await store.transact<void, Accounts>(indexKey, async (tx) => {
      // Revocation can finish after another process has already logged back in.
      // Only publish the change if the session still agrees with the operation.
      const exists = target.oauth
        ? (await oauth(name).status()).source === "oauth_session"
        : !!(await store.get(sessionKey(name)));
      if (remove === exists) return;
      const prior = tx.read() ?? { names: [] };
      const names = prior.names.filter((n) => n !== name);
      if (!remove) names.push(name);
      // Never switch to a different credential implicitly when signing out.
      if (!names.length && (!prior.active || prior.active === "default")) tx.clear();
      else tx.write({ names: names.sort(), active: remove ? prior.active : name });
    });
  }
  async function status(account?: string) {
    account ??= await active();
    if (target.oauth) {
      const result = await oauth(account).status();
      return {
        ...result,
        authenticated: result.authenticated && !result.expired,
        account,
        authType: type(),
      };
    }
    const saved = await store.get<ProjectSession>(sessionKey(account));
    const session = saved && accepts(saved) ? saved : null;
    const external =
      !session && account === "default" && security.enabled() && Boolean(environmentToken());
    const expired = session?.expiresAt !== undefined && session.expiresAt <= Date.now();
    return {
      account,
      authType: type(),
      authenticated: session ? !expired : !!external,
      source: session ? "session" : external ? "environment" : "none",
      ...(session
        ? { subject: session.user?.subject ?? account, expiresAt: session.expiresAt, expired }
        : {}),
    };
  }
  return {
    kind: "project" as const,
    resolver,
    auth: security.auth,
    forOperation: security.forOperation,
    doctorAuth: security.doctorAuth,
    isOAuth: !!target.oauth,
    async list() {
      const records = await index();
      return {
        active: pinned ?? records.active ?? "default",
        accounts: await Promise.all(records.names.map((name) => status(name))),
      };
    },
    async switchAccount(name: string) {
      accountName(name);
      await store.transact<void, Accounts>(indexKey, (tx) => {
        const accounts = tx.read();
        if (!accounts?.names.includes(name))
          invalidConfig("Unknown account. Log in with --account first");
        tx.write({ ...accounts, active: name });
      });
      return status(name);
    },
    status: () => status(),
    async register(req: Parameters<OAuth21Manager["register"]>[0]) {
      if (!target.oauth) invalidConfig("Registration requires OAuth");
      return oauth(await active()).register(req);
    },
    async login(opts: LoginOptions & Credentials) {
      if (!security.enabled())
        invalidConfig("Configure authentication for this project before login");
      const account = await active();
      if (target.oauth) {
        const result = await oauth(account).login(opts);
        if (result.status === "authenticated") await update(account);
        return result;
      }
      const usesPassword = !!target.login || type() === "basic";
      if (
        usesPassword
          ? opts.token !== undefined
          : opts.username !== undefined || opts.password !== undefined
      )
        invalidConfig(
          usesPassword
            ? "Use --username and --password-stdin for this target"
            : "Use --token-stdin for this target",
        );
      const user = opts.username ?? username();
      const pass = opts.password ?? password();
      let result: OAuthTokenResponse & { subject?: string };
      if (target.login) {
        result = await exchange(
          security.effective(),
          "login",
          { username: user, password: pass },
          opts.signal,
        );
      } else {
        const token =
          type() === "basic"
            ? basicCredential(user ?? "", pass ?? "")
            : (opts.token ?? environmentToken());
        if (!token)
          missing("Supply a credential with --token-stdin or the configured environment variable");
        result = { access_token: token };
      }
      transport(security.effective(), result.access_token);
      opts.signal?.throwIfAborted();
      const record: ProjectSession = {
        ...newSession(result, result.subject ? { subject: result.subject } : undefined),
        policy: security.policy(),
        destination: security.destination(),
      };
      await store.set(sessionKey(account), record);
      await update(account);
      return {
        status: "authenticated" as const,
        identity: { ...sessionToIdentity(record), subject: record.user?.subject ?? account },
        flow: target.login ? "login" : type(),
      };
    },
    async logout(signal?: AbortSignal) {
      const account = await active();
      if (target.oauth) {
        const result = await oauth(account).logout(signal);
        await update(account, true);
        return result;
      }
      const old = await store.transact<ProjectSession | null, ProjectSession>(
        sessionKey(account),
        (tx) => {
          const current = tx.read();
          if (current) tx.clear();
          return current;
        },
        { signal },
      );
      await update(account, true);
      if (old && target.logout)
        await exchange(
          { ...target, ...old.destination },
          "logout",
          { token: old.accessToken, refreshToken: old.refreshToken },
          signal,
        );
      return { cleared: !!old, revoked: !!(old && target.logout) };
    },
  };
}
