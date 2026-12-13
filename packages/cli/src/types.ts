import type { OAuth21Manager } from "@ai-kit/core/auth";
import type { ToolRuntime } from "@ai-kit/core/runtime";

export interface CliIo {
  stdout: { write(chunk: string): unknown; isTTY?: boolean };
  stderr: { write(chunk: string): unknown; isTTY?: boolean };
  /** Injected input is piped unless isTTY is explicitly true. */
  stdin?: { isTTY?: boolean; readAll(): Promise<string> };
}

export interface CreateCliOptions {
  /** CLI binary / application name (explicit — never guessed by crawling parent directories). */
  name: string;
  version: string;
  description?: string;
  runtime: ToolRuntime;
  /** Optional local OAuth 2.1 manager enabling `auth login|status|logout|register`. */
  authManager?: OAuth21Manager;
  /** Auto-open system browser on interactive `auth login` (default true in TTY `run()`; pass `false` or custom opener). */
  openBrowser?: boolean | ((url: string) => Promise<void> | void);
  /** Optional hook wired to `@ai-kit/mcp` `startStdioMcp` to expose `<bin> mcp`. */
  startStdioMcp?: (signal?: AbortSignal) => Promise<void>;
  /** Output format default: `auto` (TTY -> human, pipe -> JSON), `json`, or `human`. */
  defaultFormat?: "auto" | "json" | "human";
  /** Maximum tools shown in root `--help` before truncating with a search hint. Defaults to 30. */
  maxHelpTools?: number;
  /** Best-effort timeout (ms) when loading remote tools for root `--help`. Defaults to 1500. */
  helpTimeoutMs?: number;
  /** Optional custom human formatters keyed by canonical tool name. */
  humanFormatters?: Record<string, (data: unknown, meta?: Record<string, unknown>) => string>;
}

export interface CliApp {
  readonly name: string;
  readonly version: string;
  /** Execute argv with injectable I/O; returns deterministic exit code without mutating process.exitCode. */
  execute(argv: readonly string[], io?: CliIo, signal?: AbortSignal): Promise<number>;
  /** Convenience entry point for CLI binaries that wires SIGINT/SIGTERM and sets `process.exitCode`. */
  run(argv?: readonly string[]): Promise<number>;
}
