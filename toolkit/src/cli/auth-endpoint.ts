import { AuthenticationError, NetworkError } from "../core/errors/index.js";
import { createHttpClient, mergeHeaders } from "../core/http/index.js";
import { cookieHeader, httpCredential, type HttpCredentials } from "../core/tool/http-service.js";
import { assertSafeHeaderValue } from "../core/tool/contract.js";
import { isPlainRecord } from "../core/tool/json.js";
import type { OAuthTokenResponse } from "../core/auth/types.js";
import { invalidConfig, type ProjectTarget } from "./project-config.js";

type Endpoint = NonNullable<ProjectTarget["login"]>;
export type Credentials = {
  username?: string;
  password?: string;
  token?: string;
  refreshToken?: string;
};
export function missing(message: string): never {
  throw new AuthenticationError({
    subtype: "missing_credentials",
    message,
    hint: "Run ai-kit auth login or configure the required environment variables",
  });
}
function expand(value: string, vars: Credentials) {
  return value.replace(/\{([a-zA-Z]+)\}/g, (_, key: string) => {
    if (!Object.hasOwn(vars, key) || !vars[key as keyof Credentials])
      missing("Missing login field " + key);
    return vars[key as keyof Credentials]!;
  });
}
function render(value: unknown, vars: Credentials): unknown {
  if (typeof value === "string") return expand(value, vars);
  if (Array.isArray(value)) return value.map((v) => render(v, vars));
  if (isPlainRecord(value))
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, render(v, vars)]));
  return value;
}
function headers(template: Record<string, string>, vars: Credentials) {
  return Object.fromEntries(
    Object.entries(template).map(([key, v]) => {
      const value = expand(v, vars);
      assertSafeHeaderValue(value, key);
      return [key, value];
    }),
  );
}

export function transport(target: ProjectTarget, token: string): HttpCredentials {
  switch (target.authType) {
    case "custom":
      return { headers: headers(target.authHeaders!, { token }) };
    case "cookie":
      return httpCredential({ type: "cookie", name: target.cookieName ?? "session" }, token);
    case "apiKey":
      return httpCredential({ type: "apiKey", header: target.apiKeyHeader ?? "x-api-key" }, token);
    case "query":
      return httpCredential({ type: "query", param: target.apiKeyQuery ?? "key" }, token);
    default:
      return httpCredential({ type: target.authType ?? "bearer" }, token);
  }
}
function field(root: unknown, path: string): unknown {
  const keys = path.startsWith("/")
    ? path
        .slice(1)
        .split("/")
        .map((k) => k.replaceAll("~1", "/").replaceAll("~0", "~"))
    : path.split(".");
  let current = root;
  for (const key of keys) {
    if (!current || typeof current !== "object" || !Object.hasOwn(current, key)) return;
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}
function badResponse(): never {
  throw new AuthenticationError({
    subtype: "invalid_login_response",
    message: "Login response did not match the configured fields",
    retryable: true,
  });
}
function lifetime(value: unknown) {
  const seconds = typeof value === "string" && value.trim() ? Number(value) : value;
  if (
    typeof seconds !== "number" ||
    !Number.isFinite(seconds) ||
    seconds < 0 ||
    !Number.isSafeInteger(Math.trunc(seconds * 1000))
  )
    badResponse();
  return seconds;
}
function cookie(lines: string[], name: string) {
  for (const line of lines) {
    const [pair, ...attrs] = line.split(";");
    if (!pair?.trim().startsWith(name + "=")) continue;
    const value = pair.trim().slice(name.length + 1);
    cookieHeader(name, value);
    const attributes = new Map(
      attrs.map((raw) => {
        const [k, ...v] = raw.trim().split("=");
        return [k!.toLowerCase(), v.join("=")];
      }),
    );
    const seconds = attributes.get("max-age");
    const date = attributes.get("expires");
    const expiry =
      seconds !== undefined
        ? lifetime(seconds)
        : date
          ? Math.max(0, (Date.parse(date) - Date.now()) / 1000)
          : undefined;
    return { value, expiry };
  }
}

export async function exchange(
  target: ProjectTarget,
  phase: "login" | "refresh" | "logout",
  vars: Credentials,
  signal?: AbortSignal,
): Promise<OAuthTokenResponse & { subject?: string }> {
  const endpoint: Endpoint = target[phase]!;
  const template =
    endpoint.body ??
    (phase === "login"
      ? { username: "{username}", password: "{password}" }
      : phase === "refresh" && vars.refreshToken
        ? { refresh_token: "{refreshToken}" }
        : undefined);
  let body = render(template, vars);
  if (endpoint.encoding === "form" && isPlainRecord(body)) {
    const form = new URLSearchParams();
    for (const [name, value] of Object.entries(body)) {
      if (!["string", "number", "boolean"].includes(typeof value))
        invalidConfig("Form login requires scalar values");
      form.append(name, String(value));
    }
    body = form;
  }
  const auth =
    vars.token && (phase === "logout" || target.authType === "cookie")
      ? transport(target, vars.token)
      : {};
  let cookies: string[] = [];
  const http = createHttpClient({
    baseUrl: target.baseUrl,
    timeoutMs: target.timeoutMs,
    maxResponseBytes: 1024 * 1024,
    fetch: async (url, init) => {
      const result = await fetch(url, init);
      cookies = result.headers.getSetCookie();
      return result;
    },
  });
  const response = await http.request({
    method: endpoint.method ?? "POST",
    path: endpoint.path,
    body,
    signal,
    headers: mergeHeaders(target.headers, auth.headers, headers(endpoint.headers ?? {}, vars)),
    query: auth.query,
    allowHttpErrors: true,
  });
  if (response.status < 200 || response.status >= 300) {
    const code = response.status;
    if (code === 429 || code >= 500)
      throw new NetworkError({
        subtype: "auth_unavailable",
        message: "Authentication service unavailable",
        code,
        retryable: true,
      });
    throw new AuthenticationError({
      subtype: "auth_rejected",
      message: "Authentication request rejected",
      code,
      retryable: false,
    });
  }
  if (phase === "logout") return { access_token: "" };
  const data = response.data;
  const config = { ...target.login, ...endpoint };
  if (endpoint.expiresInPath) delete config.expiresAtPath;
  if (endpoint.expiresAtPath) delete config.expiresInPath;
  const sessionCookie =
    target.authType === "cookie" ? cookie(cookies, target.cookieName ?? "session") : undefined;
  const token =
    sessionCookie?.value ??
    (config.tokenPath
      ? field(data, config.tokenPath)
      : (field(data, "access_token") ?? field(data, "token")));
  if (typeof token !== "string" || !token.trim()) badResponse();
  assertSafeHeaderValue(token, "credential");
  const refreshToken = field(data, config.refreshTokenPath ?? "refresh_token");
  if (refreshToken != null && typeof refreshToken !== "string") badResponse();
  const subject = field(data, config.subjectPath ?? "sub");
  const expiry = field(data, config.expiresInPath ?? "expires_in");
  if (config.expiresInPath && expiry == null) badResponse();
  let expiresIn = expiry == null ? sessionCookie?.expiry : lifetime(expiry);
  if (config.expiresAtPath) {
    const value = field(data, config.expiresAtPath);
    if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) badResponse();
    const at =
      typeof value === "string" && !/^\d+$/.test(value) ? Date.parse(value) : Number(value);
    if (!Number.isFinite(at)) badResponse();
    expiresIn = Math.max(0, ((at < 1e12 ? at * 1000 : at) - Date.now()) / 1000);
  }
  if (expiresIn !== undefined && !Number.isSafeInteger(Math.trunc(Date.now() + expiresIn * 1000)))
    badResponse();
  if (
    config.subjectPath &&
    phase === "login" &&
    !((typeof subject === "string" && subject.trim()) || typeof subject === "number")
  )
    badResponse();
  return {
    access_token: token,
    ...(refreshToken ? { refresh_token: refreshToken } : {}),
    ...(expiresIn !== undefined ? { expires_in: expiresIn } : {}),
    ...(typeof subject === "string" || typeof subject === "number"
      ? { subject: String(subject) }
      : {}),
  };
}
