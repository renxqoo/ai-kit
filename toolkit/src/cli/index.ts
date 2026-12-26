/**
 * @myriosx/toolkit/cli — Thin, agent-native CLI adapter for @myriosx/toolkit/core.
 */
export { createCli, createGatewayCli } from "./setup.js";
export {
  defineTool,
  defineHttpService,
  defineResource,
  type ResourceOptions,
  fromOpenAPI,
  uploadFile,
  defineService,
  type HttpServiceOptions,
  type HttpServiceOperation,
  type HttpServiceSettings,
  type HttpServiceAuth,
  type HttpCredentials,
  type OpenAPIOptions,
  type OpenAPIOperationOptions,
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
  CliMcpAdapter,
  CliIo,
  ConfiguredCli,
  CreateCliOptions,
  GatewayCli,
  GatewayCliOptions,
  LocalCliOptions,
} from "./types.js";
