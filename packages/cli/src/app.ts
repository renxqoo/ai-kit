import type { OAuthGrantFlow } from "@ai-kit/core/auth";
import { ApiError, exitCodeOf, toAiKitError, ValidationError } from "@ai-kit/core/errors";
import { filterToolsByQuery, type StructuredData, type ToolMeta } from "@ai-kit/core/tool";
import { matchToolRoute, parseGlobalFlags, parseToolArguments } from "./argv.js";
import {
  renderAppHelp,
  renderHumanData,
  renderHumanError,
  renderJsonError,
  renderJsonSuccess,
  renderToolHelp,
} from "./render.js";
import type { CliApp, CliIo, CreateCliOptions } from "./types.js";

function defaultCliIo(): CliIo {
  return {
    stdout: process.stdout,
    stderr: process.stderr,
    stdin: {
      isTTY: process.stdin.isTTY,
      async readAll() {
        return await Bun.stdin.text();
      },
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
          `  login [--scope <scope>] [--port <n>] [--flow authorization_code|device|client_credentials] [--no-wait] [--device-code <code>]\n` +
          `  status\n` +
          `  logout\n` +
          `  register [--token <initialAccessToken>] [--name <clientName>] [--flow <flow>] [--redirect-uri <uri>]\n`,
      );
      return 0;
    }

    if (rest.includes("-h") || rest.includes("--help")) {
      io.stdout.write(`Usage: ${options.name} auth ${sub} [options]\n`);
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

    if (sub === "login") {
      const parsed = parseSimpleFlags(rest, ["flow", "scope", "device-code", "port"], ["no-wait"]);
      const flow = parseFlowArg(parsed.flow);
      const noWait =
        parsed["no-wait"] !== undefined ? parseStrictBool(parsed["no-wait"], "--no-wait") : false;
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
        onDevicePrompt(info) {
          if (human) {
            const url = info.verification_uri_complete ?? info.verification_uri;
            io.stderr.write(
              `Open ${url} and enter code: ${info.user_code}\nWaiting for authorization...\n`,
            );
          }
        },
        onBrowserUrl(url) {
          if (human) {
            io.stderr.write(
              `Open this URL in your browser to log in:\n  ${url}\nWaiting for authorization...\n`,
            );
          }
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

    throw new ValidationError({
      subtype: "unknown_command",
      message: `Unknown auth subcommand "${sub}"`,
      hint: `Run \`${options.name} auth --help\` for available auth commands`,
    });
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

      if (global.version) {
        io.stdout.write(`${options.name}/${options.version}\n`);
        return 0;
      }

      if (global.help || global.rest.length === 0) {
        io.stdout.write(
          renderAppHelp(options.name, options.version, options.description, {
            hasAuth: Boolean(options.authManager),
            hasMcp: Boolean(options.startStdioMcp),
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

      if (first === "tools") {
        if (rest.includes("-h") || rest.includes("--help")) {
          io.stdout.write(`Usage: ${options.name} tools [query] [--refresh]\n`);
          return 0;
        }
        let refresh = false;
        const queryTokens: string[] = [];
        for (const token of rest) {
          if (token === "--refresh") refresh = true;
          else if (token.startsWith("-")) {
            throw new ValidationError({
              subtype: "unknown_argument",
              message: `Unknown flag ${token} for "${options.name} tools"`,
            });
          } else {
            queryTokens.push(token);
          }
        }
        const query = queryTokens.join(" ").trim();
        const listed = await options.runtime.listTools(undefined, { refresh, signal });
        const matched = query ? filterToolsByQuery(listed.tools, query) : listed.tools;

        const summary = matched.map((t) => ({
          name: t.name,
          ...(t.group ? { group: t.group } : {}),
          mode: t.policy.mode,
          source: t.source,
          description: t.description,
        }));
        return writeSuccess(io, human, `${options.name}.tools`, summary, {
          count: summary.length,
          catalogVersion: listed.version,
        });
      }

      if (first === "describe") {
        if (rest.includes("-h") || rest.includes("--help")) {
          io.stdout.write(`Usage: ${options.name} describe <tool-name> [--refresh]\n`);
          return 0;
        }
        let refresh = false;
        const nameTokens: string[] = [];
        for (const token of rest) {
          if (token === "--refresh") refresh = true;
          else if (token.startsWith("-")) {
            throw new ValidationError({
              subtype: "unknown_argument",
              message: `Unknown flag ${token} for "${options.name} describe"`,
            });
          } else {
            nameTokens.push(token);
          }
        }
        const target = nameTokens.join(".");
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

      // Dynamic tool dispatch: try local offline match first if catalog listing fails when unauthenticated/offline.
      let matched: {
        tool: Awaited<ReturnType<typeof options.runtime.listTools>>["tools"][number];
        remaining: string[];
      } | null = null;
      let catalogVersion: string | undefined;

      try {
        const listed = await options.runtime.listTools(undefined, { signal });
        catalogVersion = listed.version;
        matched = matchToolRoute(global.rest, listed.tools);
        if (!matched) {
          const refreshed = await options.runtime.listTools(undefined, { refresh: true, signal });
          catalogVersion = refreshed.version;
          matched = matchToolRoute(global.rest, refreshed.tools);
        }
      } catch (listError) {
        // Fallback: allow offline/unauthenticated local tools (e.g. `local.env-check`) to resolve directly.
        const maxPos = global.rest.findIndex((t) => t.startsWith("-"));
        const limit = maxPos < 0 ? global.rest.length : maxPos;
        for (let depth = limit; depth >= 1; depth--) {
          const candidate = global.rest.slice(0, depth).join(".");
          const localTool = await options.runtime
            .describeTool(candidate, undefined, { signal })
            .catch(() => null);
          if (localTool && localTool.source === "local" && localTool.requireAuth === false) {
            matched = { tool: localTool, remaining: global.rest.slice(depth) };
            catalogVersion = "local";
            break;
          }
        }
        if (!matched) throw listError;
      }

      if (!matched) {
        throw new ValidationError({
          subtype: "unknown_command",
          message: `Unknown command or tool "${global.rest[0]}"`,
          hint: `Run \`${options.name} tools\` or \`${options.name} --help\` to inspect available commands`,
        });
      }

      const parsed = await parseToolArguments(
        matched.tool,
        matched.remaining,
        io.stdin?.readAll,
        io.stdin?.isTTY ?? true,
      );

      if (parsed.help) {
        io.stdout.write(renderToolHelp(options.name, matched.tool));
        return 0;
      }

      const result = await options.runtime.invoke({
        tool: matched.tool.name,
        descriptor: matched.tool,
        catalogVersion,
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

function parseStrictBool(raw: string, flag: string): boolean {
  if (raw === "true" || raw === "1") return true;
  if (raw === "false" || raw === "0") return false;
  throw new ValidationError({
    subtype: "invalid_boolean",
    message: `${flag} must be true, false, 1, or 0`,
    details: { param: flag },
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

const SAFE_BROWSER_LOOPBACK = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

function openSystemBrowser(rawUrl: string): void {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return;
  }
  const safe =
    parsed.protocol === "https:" ||
    (parsed.protocol === "http:" && SAFE_BROWSER_LOOPBACK.has(parsed.hostname));
  if (!safe) return;

  const cmd =
    process.platform === "darwin"
      ? ["open", rawUrl]
      : process.platform === "win32"
        ? ["cmd", "/c", "start", "", rawUrl]
        : ["xdg-open", rawUrl];
  try {
    Bun.spawn(cmd, { stdout: "ignore", stderr: "ignore" });
  } catch {
    // Ignore when system browser launcher is unavailable (URL is already printed to stderr).
  }
}
