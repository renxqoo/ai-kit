import { spawn } from "node:child_process";
import { assertSafeOAuthUrl, type OAuthGrantFlow } from "../core/auth/index.js";
import { ValidationError } from "../core/errors/index.js";
import type { StructuredData } from "../core/tool/contract-entry.js";
import { assertNoExtraArgs } from "./argv.js";
import { duplicateArgument } from "./flags.js";
import { parseBool } from "./coercion.js";
import type { CliIo, CreateCliOptions } from "./types.js";

const AUTH_SUBCOMMAND_USAGE: Readonly<Record<string, string>> = {
  login:
    "login [--scope <scope>] [--port <n>] [--flow authorization_code|device|client_credentials] [--no-wait] [--device-code <code>]",
  status: "status",
  logout: "logout",
  register:
    "register [--token-stdin|--token <initialAccessToken>] [--name <clientName>] [--flow <flow>] [--redirect-uri <uri>]",
};

async function readCredential(io: CliIo, signal?: AbortSignal) {
  if (!io.stdin || io.stdin.isTTY)
    throw new ValidationError({
      subtype: "missing_required",
      message: "Pipe the credential on standard input",
    });
  const secret = (await io.stdin.readAll(signal)).replace(/\r?\n$/, "");
  if (!secret)
    throw new ValidationError({
      subtype: "missing_required",
      message: "The piped credential is empty",
    });
  return secret;
}

export async function handleAuth(
  options: Pick<CreateCliOptions, "name" | "authManager" | "openBrowser">,
  args: readonly string[],
  io: CliIo,
  human: boolean,
  interactiveRun: boolean,
  signal?: AbortSignal,
): Promise<StructuredData | undefined> {
  const auth = options.authManager;
  if (!auth) {
    throw new ValidationError({
      subtype: "auth_not_configured",
      message: `CLI "${options.name}" does not have OAuth 2.1 authentication configured`,
    });
  }

  const [sub, ...rest] = args;
  const project = "kind" in auth ? auth : undefined;
  const usage: Record<string, string> = project
    ? {
        login: project.isOAuth
          ? AUTH_SUBCOMMAND_USAGE.login + " [--account name]"
          : "login [--account name] [--username name] [--password-stdin|--token-stdin]",
        status: "status [--account name]",
        logout: "logout [--account name]",
        list: "list",
        switch: "switch <account>",
        ...(project.isOAuth ? { register: AUTH_SUBCOMMAND_USAGE.register! } : {}),
      }
    : AUTH_SUBCOMMAND_USAGE;
  if (!sub || sub === "-h" || sub === "--help") {
    io.stdout.write(
      "Usage: " +
        options.name +
        " auth <" +
        Object.keys(usage).join("|") +
        ">\n  " +
        Object.values(usage).join("\n  ") +
        "\n",
    );
    return;
  }

  if (!Object.hasOwn(usage, sub)) {
    throw new ValidationError({
      subtype: "unknown_command",
      message: `Unknown auth subcommand "${sub}"`,
      hint: `Run \`${options.name} auth --help\` for available auth commands`,
    });
  }

  if (rest.includes("-h") || rest.includes("--help")) {
    io.stdout.write(`Usage: ${options.name} auth ${usage[sub]}\n`);
    return;
  }

  if (project && sub === "list") {
    assertNoExtraArgs(rest, options.name + " auth list");
    return project.list();
  }
  if (project && sub === "switch") {
    if (rest.length !== 1)
      throw new ValidationError({
        subtype: "invalid_argument",
        message: "Supply one account name",
      });
    return project.switchAccount(rest[0]!);
  }
  if (sub === "status") {
    assertNoExtraArgs(rest, `${options.name} auth status`);
    return { ...(await auth.status()) };
  }

  if (sub === "logout") {
    assertNoExtraArgs(rest, `${options.name} auth logout`);
    return auth.logout(signal);
  }

  if (sub === "register") {
    const parsed = parseSimpleFlags(
      rest,
      ["token", "name", "flow", "redirect-uri"],
      ["token-stdin"],
    );
    const piped = parseBool(parsed["token-stdin"] ?? "false", "--token-stdin");
    if (piped && parsed.token)
      throw new ValidationError({
        subtype: "conflicting_input",
        message: "Choose a single registration token source",
      });
    const flow = parseFlowArg(parsed.flow);
    const client = await auth.register({
      initialAccessToken: piped ? await readCredential(io, signal) : parsed.token,
      clientName: parsed.name ?? options.name,
      flow,
      redirectUris: parsed["redirect-uri"] ? [parsed["redirect-uri"]] : undefined,
      signal,
    });
    return { registered: true, clientId: client.clientId };
  }

  if (project && !project.isOAuth) {
    const parsed = parseSimpleFlags(rest, ["username"], ["password-stdin", "token-stdin"]);
    const password = parseBool(parsed["password-stdin"] ?? "false", "--password-stdin");
    const token = parseBool(parsed["token-stdin"] ?? "false", "--token-stdin");
    if (password && token)
      throw new ValidationError({
        subtype: "conflicting_input",
        message: "Choose one stdin credential",
      });
    const secret = password || token ? await readCredential(io, signal) : undefined;
    const login = await project.login({
      signal,
      username: parsed.username,
      password: password ? secret : undefined,
      token: token ? secret : undefined,
    });
    if (login.status !== "authenticated")
      throw new ValidationError({ subtype: "invalid_flow", message: "Unexpected pending login" });
    return project.status();
  }

  // sub === "login"
  const parsed = parseSimpleFlags(rest, ["flow", "scope", "device-code", "port"], ["no-wait"]);
  const flow = parseFlowArg(parsed.flow);
  const noWait =
    parsed["no-wait"] !== undefined ? parseBool(parsed["no-wait"], "--no-wait") : false;
  const callbackPort = parsed.port !== undefined ? parsePortArg(parsed.port) : undefined;

  const browserOpener =
    typeof options.openBrowser === "function"
      ? options.openBrowser
      : options.openBrowser !== false &&
          interactiveRun &&
          Boolean(io.stdout.isTTY) &&
          !process.env.CI &&
          !process.env.SSH_CONNECTION
        ? openSystemBrowser
        : undefined;

  const res = await auth.login({
    flow,
    scope: parsed.scope,
    noWait,
    deviceCode: parsed["device-code"],
    callbackPort,
    signal,
    ...(browserOpener ? { openBrowser: browserOpener } : {}),
    // Always emit interactive login guidance to stderr (never stdout) so `--json` never hangs silently.
    onDevicePrompt(info) {
      const url = info.verification_uri_complete ?? info.verification_uri;
      io.stderr.write(
        `Open ${url} and enter code: ${info.user_code}\nWaiting for authorization...\n`,
      );
    },
    onBrowserUrl(url) {
      io.stderr.write(
        `Open this URL in your browser to log in:\n  ${url}\nWaiting for authorization...\n`,
      );
    },
  });
  if (res.status === "pending_device_authorization") {
    if (human) {
      io.stderr.write(
        `Complete authorization at ${res.device.verification_uri_complete ?? res.device.verification_uri} (code: ${res.device.user_code}).\n` +
          `Then run: ${options.name} auth login --device-code ${res.device.device_code}\n`,
      );
    }
    return { ...res.device };
  }
  if (project) return { ...(await project.status()), flow: res.flow };
  return {
    authenticated: true,
    flow: res.flow,
    subject: res.identity.subject,
    ...(res.identity.name ? { name: res.identity.name } : {}),
  };
}

function parseFlowArg(flow: string | undefined): OAuthGrantFlow | undefined {
  if (!flow) return undefined;
  if (flow === "device" || flow === "authorization_code" || flow === "client_credentials") {
    return flow;
  }
  throw new ValidationError({
    subtype: "invalid_flow",
    message: `Unsupported OAuth flow "${flow}" (use device, authorization_code, or client_credentials)`,
  });
}

function parsePortArg(raw: string): number {
  const port = Number(raw);
  if (!/^\d+$/.test(raw) || port > 65535) {
    throw new ValidationError({
      subtype: "invalid_port",
      message: `--port must be an integer between 0 and 65535`,
      details: { param: "--port" },
    });
  }
  return port;
}

function parseSimpleFlags(
  argv: readonly string[],
  valueFlags: readonly string[],
  boolFlags: readonly string[] = [],
): Record<string, string> {
  const out: Record<string, string> = {};
  const valSet = new Set(valueFlags);
  const boolSet = new Set(boolFlags);

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (!token.startsWith("--")) {
      throw new ValidationError({
        subtype: "unexpected_argument",
        message: "Unexpected positional authentication argument",
      });
    }
    const eq = token.indexOf("=");
    const name = token.slice(2, eq < 0 ? undefined : eq);
    const inline = eq < 0 ? undefined : token.slice(eq + 1);

    if (Object.hasOwn(out, name)) throw duplicateArgument("--" + name);
    if (boolSet.has(name)) {
      out[name] = inline ?? (/^(?:true|false|1|0)$/.test(argv[i + 1] ?? "") ? argv[++i]! : "true");
      continue;
    }
    if (valSet.has(name)) {
      const val = inline ?? argv[++i];
      if (!val || (inline === undefined && val.startsWith("--"))) {
        throw new ValidationError({
          subtype: "missing_required",
          message: `Flag --${name} requires a value`,
          details: { param: `--${name}` },
        });
      }
      out[name] = val;
      continue;
    }
    throw new ValidationError({
      subtype: "unknown_argument",
      message: `Unknown flag --${name}`,
      details: { param: `--${name}` },
    });
  }
  return out;
}

function openSystemBrowser(rawUrl: string): void {
  let safeUrl: string;
  try {
    safeUrl = assertSafeOAuthUrl(rawUrl, "authorization_endpoint");
  } catch {
    return;
  }

  try {
    const windows = process.platform === "win32";
    // Keep the URL out of shell source, including PowerShell command strings.
    const program = windows
      ? "powershell.exe"
      : process.platform === "darwin"
        ? "open"
        : "xdg-open";
    const args = windows
      ? [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "Start-Process -FilePath $env:AI_KIT_AUTH_URL",
        ]
      : [safeUrl];
    const child = spawn(program, args, {
      stdio: "ignore",
      env: windows ? { ...process.env, AI_KIT_AUTH_URL: safeUrl } : process.env,
    });
    child.on("error", () => {});
    child.unref();
  } catch {
    // Ignore when system browser launcher is unavailable (URL is already printed to stderr).
  }
}
