/**
 * @myriosx/toolkit/cli — Thin, agent-native CLI adapter for @myriosx/toolkit/core.
 */
export { createCli, createGatewayCli } from "./setup.js";
export {
  defineTool,
  defineService,
  type DefineServiceOptions,
  type ServiceOperation,
  defineTask,
  resolveOutcome,
  waitForTask,
  type DefineToolOptions,
  type DefineTaskOptions,
  type TaskSnapshot,
  type ToolOutcome,
} from "../core/tool/index.js";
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
