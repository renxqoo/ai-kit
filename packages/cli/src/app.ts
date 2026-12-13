import { assertSafeOAuthUrl, type OAuthGrantFlow } from "@ai-kit/core/auth";
import { selectFromCatalog } from "@ai-kit/core/catalog";
import {
  ApiError,
  AuthenticationError,
  exitCodeOf,
  toAiKitError,
  ValidationError,
} from "@ai-kit/core/errors";
import {
  filterToolsByQuery,
  type StructuredData,
  type ToolDescriptor,
  type ToolMeta,
} from "@ai-kit/core/tool-contract";
import { matchToolRoute, parseBool, parseGlobalFlags, parseToolArguments } from "./argv.js";
import {
  renderAppHelp,
  renderGroupHelp,
  renderHumanData,
  renderHumanError,
  renderJsonError,
  renderJsonSuccess,
  renderToolHelp,
} from "./render.js";
import type { CliApp, CliIo, CreateCliOptions } from "./types.js";

const MAX_STDIN_BYTES = 1024 * 1024;
const MAX_TIMEOUT_MS = 2_147_483_647;
const AUTH_SUBCOMMAND_USAGE: Readonly<Record<string, string>> = {
  login:
    "login [--scope <scope>] [--port <n>] [--flow authorization_code|device|client_credentials] [--no-wait] [--device-code <code>]",
  status: "status",
  logout: "logout",
  register:
    "register [--token <initialAccessToken>] [--name <clientName>] [--flow <flow>] [--redirect-uri <uri>]",
};

async function readBoundedStdin(): Promise<string> {
  const reader = Bun.stdin.stream().getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > MAX_STDIN_BYTES) {
        await reader.cancel().catch(() => {});
        throw new ValidationError({
          subtype: "payload_too_large",
          message: `JSON payload exceeds ${MAX_STDIN_BYTES} bytes`,
          details: { param: "input" },
        });
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8").decode(merged);
}

function defaultCliIo(): CliIo {
  return {
    stdout: process.stdout,
    stderr: process.stderr,
    stdin: {
      // Bun leaves isTTY undefined for pipes.
      isTTY: Boolean(process.stdin.isTTY),
      readAll: readBoundedStdin,
    },
  };
}

/** Create a thin, zero-hardcoding CLI adapter around an `@ai-kit/core` runtime. */
export function createCli(options: CreateCliOptions): CliApp {
  const defaultFormat = options.defaultFormat ?? "auto";

  function isHuman(flag: "json" | "human" | undefined, io: CliIo): boolean {
    if (flag === "json") return false;
    if (flag === "human") return true;
    if (defaultFormat === "json") return false;
    if (defaultFormat === "human") return true;
    return Boolean(io.stdout.isTTY);
  }

  function writeSuccess(
    io: CliIo,
    human: boolean,
    source: string,
    data: StructuredData,
    meta?: ToolMeta,
  ): number {
    if (human) {
      const custom = options.humanFormatters?.[source];
      io.stdout.write(custom ? `${custom(data, meta)}\n` : renderHumanData(data));
    } else {
      io.stdout.write(renderJsonSuccess(source, data, meta));
    }
    return 0;
  }

  async function handleAuth(
    args: readonly string[],
    io: CliIo,
    human: boolean,
    interactiveRun: boolean,
    signal?: AbortSignal,
  ): Promise<number> {
    const auth = options.authManager;
    if (!auth) {
      throw new ValidationError({
        subtype: "auth_not_configured",
        message: `CLI "${options.name}" does not have OAuth 2.1 authentication configured`,
      });
    }

    const [sub, ...rest] = args;
    if (!sub || sub === "-h" || sub === "--help") {
      io.stdout.write(
        `Usage: ${options.name} auth <login|status|logout|register>\n` +
          `  ${AUTH_SUBCOMMAND_USAGE.login}\n` +
          `  ${AUTH_SUBCOMMAND_USAGE.status}\n` +
          `  ${AUTH_SUBCOMMAND_USAGE.logout}\n` +
          `  ${AUTH_SUBCOMMAND_USAGE.register}\n`,
      );
      return 0;
    }

    if (!Object.hasOwn(AUTH_SUBCOMMAND_USAGE, sub)) {
      throw new ValidationError({
        subtype: "unknown_command",
        message: `Unknown auth subcommand "${sub}"`,
        hint: `Run \`${options.name} auth --help\` for available auth commands`,
      });
    }

    if (rest.includes("-h") || rest.includes("--help")) {
      io.stdout.write(`Usage: ${options.name} auth ${AUTH_SUBCOMMAND_USAGE[sub]}\n`);
      return 0;
    }

    if (sub === "status") {
      assertNoExtraArgs(rest, `${options.name} auth status`);
      const st = await auth.status();
      return writeSuccess(
        io,
        human,
        `${options.name}.auth.status`,
        st as unknown as StructuredData,
      );
    }

    if (sub === "logout") {
      assertNoExtraArgs(rest, `${options.name} auth logout`);
      const result = await auth.logout(signal);
      return writeSuccess(io, human, `${options.name}.auth.logout`, result);
    }

    if (sub === "register") {
      const parsed = parseSimpleFlags(rest, ["token", "name", "flow", "redirect-uri"]);
      const flow = parseFlowArg(parsed.flow);
      const client = await auth.register({
        initialAccessToken: parsed.token,
        clientName: parsed.name,
        flow,
        redirectUris: parsed["redirect-uri"] ? [parsed["redirect-uri"]] : undefined,
        signal,
      });
      return writeSuccess(io, human, `${options.name}.auth.register`, {
        registered: true,
        clientId: client.clientId,
      });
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
      return writeSuccess(
        io,
        human,
        `${options.name}.auth.login`,
        res.device as unknown as StructuredData,
      );
    }
    return writeSuccess(io, human, `${options.name}.auth.login`, {
      authenticated: true,
      flow: res.flow,
      subject: res.identity.subject,
      ...(res.identity.name ? { name: res.identity.name } : {}),
    });
  }

  async function loadToolsForHelp(signal?: AbortSignal): Promise<{
    tools: readonly ToolDescriptor[];
    status: "loaded" | "unauthenticated" | "unavailable";
  }> {
    const rawTimeout = options.helpTimeoutMs;
    const timeoutMs =
      typeof rawTimeout === "number" && Number.isFinite(rawTimeout)
        ? Math.min(MAX_TIMEOUT_MS, Math.max(50, Math.floor(rawTimeout)))
        : 1_500;
    try {
      const deadline = AbortSignal.timeout(timeoutMs);
      const helpSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
      const listed = await options.runtime.listTools(undefined, { signal: helpSignal });
      return { tools: listed.tools, status: "loaded" };
    } catch (error) {
      const offlineLocal = options.runtime.listLocalOfflineTools();
      if (error instanceof AuthenticationError) {
        return { tools: offlineLocal, status: "unauthenticated" };
      }
      return { tools: offlineLocal, status: "unavailable" };
    }
  }

  async function execute(
    argv: readonly string[],
    customIo?: CliIo,
    signal?: AbortSignal,
  ): Promise<number> {
    const interactiveRun = customIo === undefined;
    const io = customIo ?? defaultCliIo();
    let human = isHuman(undefined, io);

    try {
      const global = parseGlobalFlags(argv);
      human = isHuman(global.format, io);

      // Reject unknown leading flags (e.g. `acme --bogus`, `acme --bogus --help`) with exit 2
      // before printing help/version or contacting the remote catalog.
      if (global.rest[0] === "--tool") {
        if (!global.rest[1] || global.rest[1].startsWith("-")) {
          throw new ValidationError({
            subtype: "missing_required",
            message: "--tool requires a canonical tool name",
          });
        }
      } else if (global.rest[0]?.startsWith("-")) {
        throw new ValidationError({
          subtype: "unknown_argument",
          message: `Unknown flag ${global.rest[0]}`,
          hint: `Run \`${options.name} --help\` to inspect global flags and available commands`,
          details: { param: global.rest[0] },
        });
      }

      if (global.version) {
        io.stdout.write(`${options.name}/${options.version}\n`);
        return 0;
      }

      if (global.help || global.rest.length === 0) {
        const helpCatalog = await loadToolsForHelp(signal);
        io.stdout.write(
          renderAppHelp(options.name, options.version, options.description, {
            hasAuth: Boolean(options.authManager),
            hasMcp: Boolean(options.startStdioMcp),
            tools: helpCatalog.tools,
            toolsStatus: helpCatalog.status,
            maxHelpTools: options.maxHelpTools,
          }),
        );
        return 0;
      }

      const [first, ...rest] = global.rest;

      if (first === "auth") {
        return await handleAuth(rest, io, human, interactiveRun, signal);
      }

      if (first === "mcp") {
        if (rest.includes("-h") || rest.includes("--help")) {
          io.stdout.write(`Usage: ${options.name} mcp\nStart a local stdio MCP server.\n`);
          return 0;
        }
        assertNoExtraArgs(rest, `${options.name} mcp`);
        if (!options.startStdioMcp) {
          throw new ValidationError({
            subtype: "mcp_not_enabled",
            message: `Local stdio MCP is not enabled for "${options.name}"`,
          });
        }
        await options.startStdioMcp(signal);
        return 0;
      }

      if (first === "tools" || first === "describe") {
        if (rest.includes("-h") || rest.includes("--help")) {
          const usage = first === "tools" ? "tools [query]" : "describe <tool-name>";
          io.stdout.write(`Usage: ${options.name} ${usage} [--refresh]\n`);
          return 0;
        }
        let refresh = false;
        const terms: string[] = [];
        for (const token of rest) {
          if (token === "--refresh") refresh = true;
          else if (token.startsWith("-")) {
            throw new ValidationError({
              subtype: "unknown_argument",
              message: `Unknown flag ${token} for "${options.name} ${first}"`,
            });
          } else {
            terms.push(token);
          }
        }
        if (first === "tools") {
          const query = terms.join(" ").trim();
          // The account catalog must report a missing login, even if local commands exist.
          const listed = await options.runtime.listTools(undefined, { refresh, signal });
          const summary = summarizeTools(
            query ? filterToolsByQuery(listed.tools, query) : listed.tools,
          );
          return writeSuccess(io, human, `${options.name}.tools`, summary, {
            count: summary.length,
            catalogVersion: listed.version,
          });
        }
        const target = terms.join(".");
        if (!target) {
          throw new ValidationError({
            subtype: "missing_required",
            message: `Usage: ${options.name} describe <tool-name>`,
          });
        }
        const tool = await options.runtime.describeTool(target, undefined, { refresh, signal });
        if (!tool) {
          throw new ApiError({
            subtype: "tool_not_found",
            code: 404,
            message: `Unknown tool "${target}"`,
            hint: `Run \`${options.name} tools --refresh\` to refresh available tools`,
          });
        }
        return writeSuccess(
          io,
          human,
          `${options.name}.describe`,
          tool as unknown as StructuredData,
        );
      }

      const { listed, match: matched } = await selectFromCatalog(
        (refresh) =>
          options.runtime.listTools(undefined, { signal, refresh, allowOffline: !refresh }),
        (tools) => matchToolRoute(global.rest, tools) ?? matchGroupHelp(global.rest, tools),
      );
      if (!matched) {
        throw new ValidationError({
          subtype: "unknown_command",
          message: `Unknown command or tool "${first === "--tool" ? rest[0] : first}"`,
          hint: `Run \`${options.name} tools\` or \`${options.name} --help\` to inspect available commands`,
        });
      }
      const catalogVersion = listed.version;
      if ("prefix" in matched) {
        if (!matched.explicitHelp && (global.format ?? defaultFormat) === "json") {
          const summary = summarizeTools(matched.tools);
          return writeSuccess(io, false, `${options.name}.group`, summary, {
            group: matched.prefix.join("."),
            count: summary.length,
            ...(catalogVersion ? { catalogVersion } : {}),
          });
        }
        io.stdout.write(renderGroupHelp(options.name, matched.prefix, matched.tools));
        return 0;
      }

      const parsed = await parseToolArguments(
        matched.tool,
        matched.remaining,
        io.stdin?.readAll.bind(io.stdin),
        io.stdin?.isTTY === true,
      );

      if (parsed.help) {
        io.stdout.write(renderToolHelp(options.name, matched.tool));
        return 0;
      }

      const result = await options.runtime.invoke({
        tool: matched.tool.name,
        descriptor: matched.tool,
        catalogVersion,
        offlineError: listed.offlineError,
        input: parsed.input,
        channel: "cli",
        dryRun: parsed.dryRun,
        confirmed: parsed.confirmed,
        idempotencyKey: parsed.idempotencyKey,
        signal,
      });

      if (!result.ok) {
        io.stderr.write(human ? renderHumanError(result.error) : renderJsonError(result.error));
        return exitCodeOf(result.error.category);
      }

      return writeSuccess(io, human, result.tool, result.data, result.meta);
    } catch (rawError) {
      const error = toAiKitError(rawError);
      io.stderr.write(human ? renderHumanError(error) : renderJsonError(error));
      return exitCodeOf(error.category);
    }
  }

  return {
    name: options.name,
    version: options.version,
    execute,
    async run(argv = process.argv.slice(2)) {
      const ac = new AbortController();
      const onSignal = () => ac.abort("signal");
      process.once("SIGINT", onSignal);
      process.once("SIGTERM", onSignal);
      try {
        const code = await execute(argv, undefined, ac.signal);
        process.exitCode = code;
        return code;
      } finally {
        process.off("SIGINT", onSignal);
        process.off("SIGTERM", onSignal);
      }
    },
  };
}

function summarizeTools(tools: readonly ToolDescriptor[]) {
  return tools.map((t) => ({
    name: t.name,
    ...(t.group ? { group: t.group } : {}),
    mode: t.policy.mode,
    source: t.source,
    description: t.description,
  }));
}

function matchGroupHelp(
  tokens: readonly string[],
  tools: readonly ToolDescriptor[],
): { prefix: string[]; tools: ToolDescriptor[]; explicitHelp: boolean } | null {
  if (tokens.length === 0) return null;
  const firstFlag = tokens.findIndex((t) => t.startsWith("-"));
  const prefix = firstFlag < 0 ? [...tokens] : tokens.slice(0, firstFlag);
  const trailing = firstFlag < 0 ? [] : tokens.slice(firstFlag);
  if (prefix.length === 0) return null;
  if (!trailing.every((t) => t === "-h" || t === "--help")) return null;

  const prefixDot = prefix.join(".");
  const matched = tools.filter(
    (t) => t.name.startsWith(`${prefixDot}.`) || (prefix.length === 1 && t.group === prefixDot),
  );
  return matched.length > 0 ? { prefix, tools: matched, explicitHelp: trailing.length > 0 } : null;
}

function assertNoExtraArgs(rest: readonly string[], cmdLabel: string): void {
  if (rest.length > 0) {
    throw new ValidationError({
      subtype: "unexpected_argument",
      message: `Unexpected argument "${rest[0]}" for "${cmdLabel}"`,
    });
  }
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
  if (!/^\d+$/.test(raw)) {
    throw new ValidationError({
      subtype: "invalid_port",
      message: `--port must be an integer between 0 and 65535`,
      details: { param: "--port" },
    });
  }
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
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
        message: `Unexpected argument "${token}"`,
      });
    }
    const eq = token.indexOf("=");
    const name = token.slice(2, eq < 0 ? undefined : eq);
    const inline = eq < 0 ? undefined : token.slice(eq + 1);

    if (boolSet.has(name)) {
      out[name] = inline ?? "true";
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
    if (process.platform === "win32") {
      // Pass URL strictly via environment variable — NEVER through `cmd /c start`, which splits on `&` and allows shell injection.
      Bun.spawn(
        [
          "powershell.exe",
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "Start-Process -FilePath $env:AI_KIT_AUTH_URL",
        ],
        {
          env: { ...process.env, AI_KIT_AUTH_URL: safeUrl },
          stdout: "ignore",
          stderr: "ignore",
        },
      );
      return;
    }
    const cmd = process.platform === "darwin" ? ["open", safeUrl] : ["xdg-open", safeUrl];
    Bun.spawn(cmd, { stdout: "ignore", stderr: "ignore" });
  } catch {
    // Ignore when system browser launcher is unavailable (URL is already printed to stderr).
  }
}
