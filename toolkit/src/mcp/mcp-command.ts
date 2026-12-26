import { makeCancelledError } from "../core/store/concurrency.js";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { ValidationError } from "../core/errors/index.js";
import { createMcpClient } from "./client.js";
import { standalone } from "../cli/install.js";
import type { Target } from "./mcp-config.js";

function invalid(message: string): never {
  throw new ValidationError({ subtype: "invalid_argument", message });
}

export async function mcpCommand(
  name: string,
  args: string[],
  signal?: AbortSignal,
  launchArgs: readonly string[] = [],
) {
  if (signal?.aborted) throw makeCancelledError("MCP command cancelled", signal.reason);
  const [action, ...flags] = args;
  if (!action || !["config", "install", "uninstall", "status", "doctor", "test"].includes(action))
    invalid("Expected mcp config, install, uninstall, status, doctor or test");
  const values = (() => {
    try {
      const result = parseArgs({
        args: flags,
        options: { client: { type: "string" }, path: { type: "string" } },
        tokens: true,
      });
      if (result.tokens.length !== Object.keys(result.values).length) invalid("Duplicate option");
      return result.values;
    } catch {
      return invalid("Use --client <client> and optional --path <config file>");
    }
  })();
  const target = values.client as Target | undefined;
  if (values.path !== undefined && (!target || !values.path.trim() || action === "config"))
    invalid("--path requires --client and a configuration file");
  const entry = typeof Bun === "undefined" ? process.argv[1] : Bun.main;
  const launch = {
    command: process.execPath,
    args: [...(standalone ? [] : [resolve(entry!)]), ...launchArgs, "mcp"],
  };
  let configuration;
  if (target !== undefined || (action !== "doctor" && action !== "test")) {
    const { clientSettings, clients, configPath } = await import("./mcp-config.js");
    if (signal?.aborted) throw makeCancelledError("MCP command cancelled", signal.reason);
    if (target !== undefined && !clients.includes(target))
      invalid("Supported MCP clients: " + clients.join(", "));
    if (action === "config") return clientSettings(target ?? "cursor", name, launch);
    const status = (client: Target, op: "install" | "uninstall" | "status" = "status") =>
      clientSettings(client, name, launch).manage(
        op,
        values.path ? resolve(values.path) : configPath(client),
      );
    if (action === "install" || action === "uninstall") {
      const detected = target ? [target] : clients.filter((c) => existsSync(configPath(c)));
      if (detected.length !== 1) invalid("Select --client " + clients.join(" | "));
      return { data: status(detected[0]!, action) };
    }
    if (action === "status")
      return { data: { clients: (target ? [target] : clients).map((c) => status(c)) } };
    if (target) configuration = status(target);
  }
  if (action === "doctor") {
    const executable = existsSync(launch.command);
    const script = standalone || existsSync(launch.args[0]!);
    return {
      data: {
        ready: executable && script && (!configuration || configuration.status === "installed"),
        executable,
        script,
        configuration,
      },
    };
  }
  // Probe this application only. Never execute a command read from another program's settings.
  if (configuration && configuration.status !== "installed")
    invalid("This client does not have the expected MCP entry");
  const client = await createMcpClient({
    ...launch,
    signal,
    timeoutMs: 10000,
    stderr: "ignore" as const,
  });
  try {
    const tools = await client.listTools({ signal });
    return {
      data: { connected: true, count: tools.length, tools: tools.map((tool) => tool.name) },
    };
  } finally {
    await client.close();
  }
}
