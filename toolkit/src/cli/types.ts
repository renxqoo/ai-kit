import type { ProjectAuthManager } from "./project-auth.js";
import type { OAuth21Manager, OAuth21ManagerOptions } from "../core/auth/index.js";
import type { TransactionalStore } from "../core/store/index.js";
import type { AnyLocalTool, StructuredData } from "../core/tool/contract-entry.js";
import type { ToolRuntime, RuntimePlugin, RemoteInvoker } from "../core/runtime/index.js";

export interface CliIo {
  stdout: { write(chunk: string): unknown; isTTY?: boolean };
  stderr: { write(chunk: string): unknown; isTTY?: boolean };
  prompt?: (label: string, signal?: AbortSignal) => Promise<string>;
  /** Piped unless isTTY is true. Readers should release resources when the signal aborts. */
  stdin?: { isTTY?: boolean; readAll(signal?: AbortSignal): Promise<string> };
}

/** The CLI depends only on this interface. The implementation owns its transport and settings. */
export interface CliMcpAdapter {
  start(options: {
    name: string;
    version: string;
    runtime: ToolRuntime;
    signal?: AbortSignal;
  }): Promise<void>;
  commands?: {
    help: readonly string[];
    usage: string;
    run(
      name: string,
      args: string[],
      signal?: AbortSignal,
    ): Promise<{ data: StructuredData; snippet?: string }>;
  };
}

interface CliSettings {
  /** CLI binary / application name (explicit — never guessed by crawling parent directories). */
  name: string;
  /** Defaults to 0.0.0. */
  version?: string;
  description?: string;
  /** Opt in with stdioMcp() from @myriosx/toolkit/mcp/cli. */
  mcp?: false | CliMcpAdapter;
  /** Project or OAuth 2.1 manager for local authentication commands. */
  authManager?: OAuth21Manager | ProjectAuthManager;
  /** Auto-open system browser on interactive `auth login` (default true in TTY `run()`; pass `false` or custom opener). */
  openBrowser?: boolean | ((url: string) => Promise<void> | void);
  /** Optional hook wired to `@myriosx/toolkit/mcp` `startStdioMcp` to expose `<bin> mcp`. */
  startStdioMcp?: (signal?: AbortSignal) => Promise<void>;
  /** Output format default: `auto` (TTY -> human, pipe -> JSON), `json`, or `human`. */
  defaultFormat?: "auto" | "json" | "human";
  /** Maximum tools shown in root `--help` before truncating with a search hint. Defaults to 30. */
  maxHelpTools?: number;
  /** Best-effort timeout (ms) when loading remote tools for root `--help`. Defaults to 1500. */
  helpTimeoutMs?: number;
  /** Flags consumed by an embedding executable before CLI routing. */
  reservedFlags?: readonly string[];
  /** Optional custom human formatters keyed by canonical tool name. */
  humanFormatters?: Record<string, (data: unknown, meta?: Record<string, unknown>) => string>;
}

export interface CreateCliOptions extends CliSettings {
  runtime: ToolRuntime;
  tools?: never;
  resources?: never;
}

type Resources = readonly (readonly AnyLocalTool[])[];
export type LocalCliOptions = CliSettings & {
  plugins?: readonly RuntimePlugin[];
  runtime?: never;
} & (
    | { tools: readonly AnyLocalTool[]; resources?: Resources }
    | { tools?: readonly AnyLocalTool[]; resources: Resources }
  );

export interface GatewayCliOptions extends Omit<CliSettings, "authManager"> {
  plugins?: readonly RuntimePlugin[];
  invoker?: RemoteInvoker;
  gateway: string;
  tools?: readonly AnyLocalTool[];
  /** Defaults to the gateway for both issuer and resource. */
  oauth?: Omit<OAuth21ManagerOptions, "namespace" | "store" | "fetch" | "openBrowser"> & {
    namespace?: string;
  };
  /** Override the default directory under ~/.ai-kit. Ignored when store is supplied. */
  stateDir?: string;
  store?: TransactionalStore;
  /** Catalog freshness window in milliseconds. */
  ttlMs?: number;
  /** Shared by login, catalog, and invocation. */
  fetch?: OAuth21ManagerOptions["fetch"];
}

export interface ConfiguredCli extends CliApp {
  readonly runtime: ToolRuntime;
}

export interface GatewayCli extends ConfiguredCli {
  readonly authManager: OAuth21Manager;
}

export interface CliApp {
  readonly name: string;
  readonly version: string;
  /** Execute argv with injectable I/O; returns deterministic exit code without mutating process.exitCode. */
  execute(argv: readonly string[], io?: CliIo, signal?: AbortSignal): Promise<number>;
  /** Convenience entry point for CLI binaries that wires SIGINT/SIGTERM and sets `process.exitCode`. */
  run(argv?: readonly string[]): Promise<number>;
}

export type AppOptions = Omit<CreateCliOptions, "tools" | "resources" | "mcp" | "startStdioMcp"> & {
  version: string;
  mcp?: CliMcpAdapter;
};
