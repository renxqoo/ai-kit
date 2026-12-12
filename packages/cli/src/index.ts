/**
 * @ai-kit/cli — Thin, agent-native CLI adapter for @ai-kit/core.
 */
export { createCli } from "./app.js";
export { matchToolRoute, parseGlobalFlags, parseToolArguments } from "./argv.js";
export type { GlobalFlags, ParsedToolInvocation } from "./argv.js";
export type { CliApp, CliIo, CreateCliOptions } from "./types.js";
