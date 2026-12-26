#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { createCli } from "./cli/setup.js";
import { loadProject } from "./cli/project.js";
import { parseGlobalFlags } from "./cli/argv.js";
import { renderHumanError, renderJsonError } from "./cli/render.js";
import { exitCodeOf, toAiKitError } from "./core/errors/index.js";

const argv = process.argv.slice(2);
try {
  const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const { args, runtime, mcp, authManager } = loadProject(argv);
  // Resolve the optional subpath in this package only on the explicit MCP route.
  // A CLI-only build never traverses the transport or its optional peers.
  const adapter: typeof import("./mcp/cli.js") | undefined = mcp
    ? await import(import.meta.resolve("@myriosx/toolkit/mcp/cli"))
    : undefined;
  const cli = createCli({
    name: "ai-kit",
    version,
    runtime,
    authManager,
    description:
      "Select your API with --config <file> and --env <name>. Pin an account with --account <name> before the command. See `ai-kit auth --help` and `ai-kit mcp --help`.",
    reservedFlags: ["env", "config"],
    mcp: adapter?.stdioMcp(mcp),
  });
  await cli.run(args);
} catch (cause) {
  const error = toAiKitError(cause);
  const { format } = parseGlobalFlags(argv);
  const human = format === "human" || (!format && process.stdout.isTTY);
  process.stderr.write(human ? renderHumanError(error, "ai-kit") : renderJsonError(error));
  process.exitCode = exitCodeOf(error.category);
}
