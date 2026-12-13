/**
 * @ai-kit/cli — Thin, agent-native CLI adapter for @ai-kit/core.
 */
export { createCli, createGatewayCli } from "./setup.js";
export { defineTool, type DefineToolOptions } from "@ai-kit/core/tool";
export { matchToolRoute, parseGlobalFlags, parseToolArguments } from "./argv.js";
export type { GlobalFlags, ParsedToolInvocation } from "./argv.js";
export type {
  CliApp,
  CliIo,
  ConfiguredCli,
  CreateCliOptions,
  GatewayCli,
  GatewayCliOptions,
  LocalCliOptions,
} from "./types.js";
