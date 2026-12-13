import { createReadStream } from "node:fs";
import { handleAuth } from "./auth.js";
import { selectFromCatalog } from "../core/catalog/index.js";
import {
  ApiError,
  AuthenticationError,
  exitCodeOf,
  toAiKitError,
  ValidationError,
} from "../core/errors/index.js";
import {
  filterToolsByQuery,
  type StructuredData,
  type ToolDescriptor,
  type ToolMeta,
} from "../core/tool/contract-entry.js";
import {
  assertNoExtraArgs,
  matchToolRoute,
  parseGlobalFlags,
  parseToolArguments,
  toolCommand,
} from "./argv.js";
import { installCommand, standalone } from "./install.js";
import { invokeCli } from "./pagination.js";
import { suggestCommand } from "./suggest.js";
import {
  renderAppHelp,
  renderGroupHelp,
  renderHumanData,
  renderHumanError,
  renderInstallation,
  renderPage,
  renderJsonError,
  renderJsonSuccess,
  renderToolHelp,
} from "./render.js";
import type { ConfiguredCli, CliIo, CreateCliOptions } from "./types.js";

const MAX_STDIN_BYTES = 1024 * 1024;
const MAX_TIMEOUT_MS = 2_147_483_647;

async function readBoundedStdin(): Promise<string> {
  // Bun.stdin.stream() restarts redirected regular files at offset zero.
  // Read descriptor 0 directly so the parent and child share a cursor.
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of createReadStream("", { fd: 0, autoClose: false })) {
    total += chunk.length;
    if (total > MAX_STDIN_BYTES) {
      throw new ValidationError({
        subtype: "payload_too_large",
        message: `JSON payload exceeds ${MAX_STDIN_BYTES} bytes`,
        details: { param: "input" },
      });
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, total).toString("utf8");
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

/** Create a thin, zero-hardcoding CLI adapter around an `@myriosx/toolkit/core` runtime. */
export function createCliApp(
  options: Omit<CreateCliOptions, "tools"> & { version: string },
): ConfiguredCli {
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
    source: string | ToolDescriptor,
    data: StructuredData,
    meta?: ToolMeta,
    pageLimit?: number,
  ): number {
    const name = typeof source === "string" ? source : source.name;
    const custom = options.humanFormatters?.[name];
    if (!human) {
      io.stdout.write(renderJsonSuccess(name, data, meta));
    } else if (custom) {
      io.stdout.write(`${custom(data, meta)}\n`);
    } else {
      const preview = meta?.dryRun ? "Dry run — preview only\n" : "";
      const page =
        typeof source !== "string" && meta?.pagination
          ? renderPage(source, meta, pageLimit, Array.isArray(data) ? data.length : undefined)
          : "";
      io.stdout.write(preview + renderHumanData(data) + page);
    }
    return 0;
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
    let selected: ToolDescriptor | undefined;
    let input: Record<string, unknown> | undefined;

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
      } else if (global.rest[0]?.startsWith("-") && global.rest[0] !== "--install") {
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

      if (global.rest[0] === "--install") {
        if (global.help || global.rest.includes("--help") || global.rest.includes("-h")) {
          io.stdout.write(
            `Usage: ${options.name} --install [--dir <path>]\nInstall or update this standalone CLI in ~/.local/bin or the chosen directory.\n`,
          );
          return 0;
        }
        const result = await installCommand(options.name, global.rest.slice(1), signal);
        const data = { ...result, version: options.version };
        if (!human) return writeSuccess(io, false, options.name + ".install", data);
        io.stdout.write(renderInstallation(options.name, data, Boolean(options.authManager)));
        return 0;
      }

      if (global.help || global.rest.length === 0) {
        const helpCatalog = await loadToolsForHelp(signal);
        io.stdout.write(
          renderAppHelp(options.name, options.version, options.description, {
            hasAuth: Boolean(options.authManager),
            hasMcp: Boolean(options.startStdioMcp),
            standalone,
            tools: helpCatalog.tools,
            toolsStatus: helpCatalog.status,
            maxHelpTools: options.maxHelpTools,
          }),
        );
        return 0;
      }

      const [first, ...rest] = global.rest;

      if (first === "auth") {
        const data = await handleAuth(options, rest, io, human, interactiveRun, signal);
        if (data === undefined) return 0;
        return writeSuccess(io, human, `${options.name}.auth.${rest[0]}`, data);
      }

      if (first === "mcp") {
        if (rest.includes("-h") || rest.includes("--help")) {
          io.stdout.write(
            `Usage: ${options.name} mcp [config]\nStart a local stdio MCP server, or print client settings with mcp config.\n`,
          );
          return 0;
        }

        if (!options.startStdioMcp) {
          throw new ValidationError({
            subtype: "mcp_not_enabled",
            message: `Local stdio MCP is not enabled for "${options.name}"`,
          });
        }
        if (rest[0] === "config") {
          assertNoExtraArgs(rest.slice(1), `${options.name} mcp config`);
          const args = standalone
            ? ["mcp"]
            : [typeof Bun === "undefined" ? process.argv[1] : Bun.main, "mcp"];
          const data = { mcpServers: { [options.name]: { command: process.execPath, args } } };
          if (global.format === "json")
            return writeSuccess(io, false, options.name + ".mcp.config", data);
          io.stdout.write(JSON.stringify(data, null, 2) + "\n");
          return 0;
        }
        assertNoExtraArgs(rest, `${options.name} mcp`);
        await options.startStdioMcp(signal);
        return 0;
      }

      if (first === "tools" || first === "describe") {
        if (rest.includes("-h") || rest.includes("--help")) {
          const usage = first === "tools" ? "tools [query] [--verbose]" : "describe <tool-name>";
          io.stdout.write(`Usage: ${options.name} ${usage} [--refresh]\n`);
          return 0;
        }
        let refresh = false;
        let verbose = false;
        const terms: string[] = [];
        for (const token of rest) {
          if (token === "--refresh") refresh = true;
          else if (first === "tools" && token === "--verbose") verbose = true;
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
          const matches = query ? filterToolsByQuery(listed.tools, query) : listed.tools;
          if (human && verbose && matches.length) {
            io.stdout.write(matches.map((tool) => renderToolHelp(options.name, tool)).join("\n"));
            return 0;
          }
          return writeSuccess(
            io,
            human,
            `${options.name}.tools`,
            verbose ? matches : summarizeTools(matches),
            {
              count: matches.length,
              catalogVersion: listed.version,
            },
          );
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
        const suggestion = suggestCommand(
          global.rest,
          listed.tools.map((t) => t.name),
        );
        throw new ValidationError({
          subtype: "unknown_command",
          message: "Unknown command or tool",
          hint: suggestion
            ? `Did you mean \`${options.name} ${toolCommand(suggestion)}\`? Run it with --help to inspect parameters.`
            : `Run \`${options.name} tools\` or \`${options.name} --help\` to inspect available commands`,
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

      selected = matched.tool;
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

      input = parsed.input;
      const result = await invokeCli(
        options.runtime,
        {
          tool: matched.tool.name,
          onProgress: human
            ? ({ state, progress }) => {
                io.stderr.write(`${state}${progress === undefined ? "" : " " + progress + "%"}\n`);
              }
            : undefined,
          descriptor: matched.tool,
          catalogVersion,
          offlineError: listed.offlineError,
          input,
          channel: "cli",
          dryRun: parsed.dryRun,
          confirmed: parsed.confirmed,
          idempotencyKey: parsed.idempotencyKey,
          signal,
        },
        parsed.pageLimit,
      );
      return writeSuccess(io, human, selected, result.data, result.meta, parsed.pageLimit);
    } catch (rawError) {
      const error = toAiKitError(rawError);
      io.stderr.write(
        human
          ? renderHumanError(error, options.name, selected, Boolean(options.authManager), input)
          : renderJsonError(error),
      );
      return exitCodeOf(error.category);
    }
  }

  return {
    name: options.name,
    version: options.version,
    runtime: options.runtime,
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
