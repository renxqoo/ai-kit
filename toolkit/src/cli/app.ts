import type { InvokeRequest } from "../core/runtime/index.js";
import { observe } from "../core/store/concurrency.js";
import { invokeBatch } from "./batch.js";
import { promptForInput } from "./interactive.js";
import { invalidOption } from "./options.js";
import { selectFromCatalog } from "../core/catalog/index.js";
import { exitCodeOf, InternalError, toAiKitError, ValidationError } from "../core/errors/index.js";
import type { ToolDescriptor } from "../core/tool/contract-entry.js";
import { matchToolRoute, parseGlobalFlags, parseToolArguments, toolCommand } from "./argv.js";
import { summarizeTools } from "../core/tool/search.js";
import { createBuiltins } from "./builtins.js";
import { renderCatalogExamples, renderExamples, renderGroupHelp, renderToolHelp } from "./help.js";
import { readBoundedStdin } from "./input.js";
import { invokeCli } from "./pagination.js";
import { createWriter, renderHumanError, renderJsonError } from "./render.js";
import { suggestCommand } from "./suggest.js";
import type { AppOptions, ConfiguredCli, CliIo } from "./types.js";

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
export function createCliApp(options: AppOptions): ConfiguredCli {
  const defaultFormat = options.defaultFormat ?? "auto";

  function isHuman(flag: "json" | "human" | undefined, io: CliIo): boolean {
    if (flag === "json") return false;
    if (flag === "human") return true;
    if (defaultFormat === "json") return false;
    if (defaultFormat === "human") return true;
    return Boolean(io.stdout.isTTY);
  }

  const writeSuccess = createWriter(options);
  const runBuiltin = createBuiltins(options, writeSuccess);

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
      } else if (global.rest.length === 1 && global.rest[0] === "--examples") {
        const { tools } = await options.runtime.listTools(undefined, { signal });
        io.stdout.write(renderCatalogExamples(options.name, tools, options.maxHelpTools));
        return 0;
      } else if (global.rest[0]?.startsWith("-") && global.rest[0] !== "--install") {
        throw new ValidationError({
          subtype: "unknown_argument",
          message: `Unknown flag ${global.rest[0]}`,
          hint: `Run \`${options.name} --help\` to inspect global flags and available commands`,
          details: { param: global.rest[0] },
        });
      }

      const status = await runBuiltin(global, io, human, interactiveRun, signal);
      if (status !== undefined) return status;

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
        if (matched.examples) {
          io.stdout.write(renderCatalogExamples(options.name, matched.tools, options.maxHelpTools));
          return 0;
        }
        if (!matched.explicitHelp && (global.format ?? defaultFormat) === "json") {
          const summary = summarizeTools(matched.tools, { includeSource: true });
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
        signal,
        options.reservedFlags,
      );

      if (parsed.help) {
        io.stdout.write(renderToolHelp(options.name, matched.tool, options.reservedFlags));
        return 0;
      }

      if (parsed.examples) {
        io.stdout.write(renderExamples(options.name, selected));
        return 0;
      }
      if (parsed.format && global.format)
        invalidOption("Use --format by itself or choose --json / --no-json");
      input = parsed.input;
      if (parsed.interactive) await promptForInput(selected, input, io, signal);
      const start = performance.now();
      const request: InvokeRequest = {
        onHttp: parsed.verbose
          ? ({ method, origin, status, durationMs }) => {
              io.stderr.write(
                "HTTP " +
                  method +
                  " " +
                  origin +
                  " " +
                  (status ?? "failed") +
                  " " +
                  durationMs.toFixed(1) +
                  " ms\n",
              );
            }
          : undefined,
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
      };
      try {
        const result = parsed.items
          ? await invokeBatch(options.runtime, request, parsed.items, parsed)
          : await invokeCli(options.runtime, request, parsed.pageLimit);
        try {
          return writeSuccess(
            io,
            human,
            selected,
            result.data,
            result.meta,
            parsed.pageLimit,
            parsed,
          );
        } catch (cause) {
          if (selected.policy.mode !== "write" || parsed.dryRun) throw cause;
          const completed = parsed.items?.length ?? 1;
          throw new InternalError({
            subtype: "output_failed",
            message: `${completed} ${completed === 1 ? "write" : "writes"} completed, but the CLI could not deliver the result.`,
            hint: "Do not repeat completed writes. Check the saved data with a read operation.",
            retryable: false,
            details: { completed },
            cause,
          });
        }
      } finally {
        if (parsed.verbose) {
          const timing = selected.name + " " + (performance.now() - start).toFixed(1) + " ms\n";
          void observe(() => io.stderr.write(timing));
        }
      }
    } catch (rawError) {
      const error = toAiKitError(rawError);
      io.stderr.write(
        human
          ? renderHumanError(
              error,
              options.name,
              selected,
              Boolean(options.authManager),
              input,
              options.reservedFlags,
            )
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

function matchGroupHelp(
  tokens: readonly string[],
  tools: readonly ToolDescriptor[],
): { prefix: string[]; tools: ToolDescriptor[]; explicitHelp: boolean; examples: boolean } | null {
  if (tokens.length === 0) return null;
  const firstFlag = tokens.findIndex((t) => t.startsWith("-"));
  const prefix = firstFlag < 0 ? [...tokens] : tokens.slice(0, firstFlag);
  const trailing = firstFlag < 0 ? [] : tokens.slice(firstFlag);
  if (prefix.length === 0) return null;
  if (!trailing.every((t) => t === "-h" || t === "--help" || t === "--examples")) return null;

  const prefixDot = prefix.join(".");
  const matched = tools.filter(
    (t) => t.name.startsWith(`${prefixDot}.`) || (prefix.length === 1 && t.group === prefixDot),
  );
  return matched.length > 0
    ? {
        prefix,
        tools: matched,
        explicitHelp: trailing.length > 0,
        examples: trailing.includes("--examples"),
      }
    : null;
}
