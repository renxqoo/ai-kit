import { ValidationError } from "../core/errors/index.js";
import type { CliMcpAdapter } from "../cli/types.js";
import type { McpServerBridgeOptions } from "./types.js";

export type StdioCliOptions = Pick<
  McpServerBridgeOptions,
  "mode" | "adaptiveThreshold" | "instructions" | "resources" | "prompts"
> & {
  /** Optional server and desktop entry name. Defaults to the CLI name. */
  name?: string;
  /** Global options required to reopen the same CLI project before the mcp command. */
  launchArgs?: readonly string[];
};

async function loadOptional<T>(load: () => Promise<T>): Promise<T> {
  try {
    return await load();
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException)?.code;
    if (
      cause instanceof Error &&
      (code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND")
    ) {
      const peer = ["@modelcontextprotocol/sdk", "jsonc-parser", "smol-toml"].find((name) =>
        cause.message.includes(name),
      );
      if (peer)
        throw new ValidationError({
          subtype: "missing_mcp_dependency",
          message: "Missing optional MCP dependency " + peer,
          details: { dependency: peer },
          hint:
            peer === "@modelcontextprotocol/sdk"
              ? "Run npm install @modelcontextprotocol/sdk@^1.32.2 in the toolkit project"
              : "Run npm install jsonc-parser@^3.3.1 smol-toml@^1.9.1 for desktop configuration",
          cause,
        });
    }
    throw cause;
  }
}

/** Load the protocol and configuration modules only for the requested MCP command. */
export function stdioMcp(options: StdioCliOptions = {}): CliMcpAdapter {
  const { name: serverName, launchArgs, ...settings } = options;
  return {
    async start(context) {
      const { startStdioMcp } = await loadOptional(() => import("./stdio.js"));
      const server = await startStdioMcp({
        ...settings,
        ...context,
        name: serverName ?? context.name,
      });
      await server.closed;
    },
    commands: {
      help: [
        "  mcp config                         Print client settings for this executable",
        "  mcp install|uninstall|status       Manage a client entry with --client",
        "  mcp doctor|test                    Check setup or test tool discovery",
      ],
      usage:
        "[config|install|uninstall|status|doctor|test] [--client claude-desktop|cursor|codex|vscode] [--path file]",
      async run(name, args, signal) {
        return loadOptional(async () => {
          const { mcpCommand } = await import("./mcp-command.js");
          return mcpCommand(serverName ?? name, args, signal, launchArgs);
        });
      },
    },
  };
}
