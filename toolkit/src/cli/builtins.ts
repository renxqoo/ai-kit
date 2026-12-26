import { summarizeTools } from "../core/tool/search.js";
import { waitWithSignal } from "../core/store/concurrency.js";
import { ApiError, AuthenticationError, ValidationError } from "../core/errors/index.js";
import {
  filterToolsByQuery,
  type ToolDescriptor,
  type StructuredData,
} from "../core/tool/contract-entry.js";
import { renderCompletion } from "./completion.js";
import { handleAuth } from "./auth.js";
import { type GlobalFlags } from "./argv.js";
import { renderAppHelp, renderToolHelp } from "./help.js";
import { installCommand, standalone } from "./install.js";
import { type createWriter, renderInstallation } from "./render.js";
import type { AppOptions, CliIo } from "./types.js";

const MAX_TIMEOUT_MS = 2_147_483_647;

export function createBuiltins(options: AppOptions, writeSuccess: ReturnType<typeof createWriter>) {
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
      const listed = await waitWithSignal(
        options.runtime.listTools(undefined, { signal: helpSignal }),
        helpSignal,
      );
      return { tools: listed.tools, status: "loaded" };
    } catch (error) {
      const offlineLocal = options.runtime.listLocalOfflineTools();
      if (error instanceof AuthenticationError) {
        return { tools: offlineLocal, status: "unauthenticated" };
      }
      return { tools: offlineLocal, status: "unavailable" };
    }
  }

  return async function runBuiltin(
    global: GlobalFlags,
    io: CliIo,
    human: boolean,
    interactiveRun: boolean,
    signal?: AbortSignal,
  ): Promise<number | undefined> {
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
          mcp: options.mcp,
          standalone,
          tools: helpCatalog.tools,
          toolsStatus: helpCatalog.status,
          maxHelpTools: options.maxHelpTools,
        }),
      );
      return 0;
    }

    const [first, ...rest] = global.rest;

    if (first === "completion") {
      if (rest.length !== 1 || !["bash", "zsh", "fish"].includes(rest[0]!)) {
        const usage = "Usage: " + options.name + " completion bash|zsh|fish";
        if (rest[0] === "--help" || rest[0] === "-h") {
          io.stdout.write(usage + "\n");
          return 0;
        }
        throw new ValidationError({ subtype: "invalid_argument", message: usage });
      }
      const { tools } = await options.runtime.listTools(undefined, { signal });
      io.stdout.write(renderCompletion(options, tools, rest[0]!));
      return 0;
    }

    if (first === "auth") {
      const data = await handleAuth(options, rest, io, human, interactiveRun, signal);
      if (data === undefined) return 0;
      return writeSuccess(io, human, `${options.name}.auth.${rest[0]}`, data);
    }

    if (first === "mcp") {
      if (!options.mcp) {
        throw new ValidationError({
          subtype: "mcp_not_enabled",
          message: `Local stdio MCP is not enabled for "${options.name}"`,
        });
      }
      const { commands } = options.mcp;
      if (rest.includes("-h") || rest.includes("--help")) {
        io.stdout.write(`Usage: ${options.name} mcp${commands ? " " + commands.usage : ""}\n`);
        return 0;
      }
      if (rest.length) {
        if (!commands)
          throw new ValidationError({
            subtype: "mcp_not_enabled",
            message: "The configured server does not provide management commands",
          });
        const result = await commands.run(options.name, rest, signal);
        if (result.snippet !== undefined && global.format !== "json") {
          io.stdout.write(result.snippet);
          return 0;
        }
        return writeSuccess(io, human, options.name + ".mcp." + rest[0], result.data);
      }
      await options.mcp.start({
        name: options.name,
        version: options.version,
        runtime: options.runtime,
        signal,
      });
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
          io.stdout.write(
            matches
              .map((tool) => renderToolHelp(options.name, tool, options.reservedFlags))
              .join("\n"),
          );
          return 0;
        }
        return writeSuccess(
          io,
          human,
          `${options.name}.tools`,
          verbose ? matches : summarizeTools(matches, { includeSource: true }),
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
      return writeSuccess(io, human, `${options.name}.describe`, tool as unknown as StructuredData);
    }
  };
}
