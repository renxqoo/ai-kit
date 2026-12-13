import { createOAuth21Manager } from "../core/auth/index.js";
import { createHttpCatalog } from "../core/catalog/index.js";
import { createRuntime } from "../core/runtime/index.js";
import { createFileStore } from "../core/store/local.js";
import { createCliApp } from "./app.js";
import type {
  ConfiguredCli,
  CreateCliOptions,
  GatewayCli,
  GatewayCliOptions,
  LocalCliOptions,
} from "./types.js";

/** Existing runtimes opt into stdio. Tool lists include it by default. */
export function createCli(options: CreateCliOptions | LocalCliOptions): ConfiguredCli {
  const { name, version = "0.0.0" } = options;
  const runtime =
    options.runtime ??
    createRuntime({
      tools: options.tools,
      plugins: options.plugins,
      auth: options.authManager?.resolver,
    });
  const autoStdio = options.mcp ?? !options.runtime;
  const startStdioMcp =
    options.startStdioMcp ??
    (autoStdio
      ? async (signal?: AbortSignal) => {
          const mcp = await import("../mcp/index.js");
          const handle = await mcp.startStdioMcp({ name, version, runtime, signal });
          await handle.closed;
        }
      : undefined);
  return createCliApp({ ...options, runtime, version, startStdioMcp });
}

/** The local CLI and stdio server share the same account, catalog, and runtime. */
export function createGatewayCli(options: GatewayCliOptions): GatewayCli {
  const {
    gateway,
    name,
    fetch,
    oauth,
    tools,
    plugins,
    invoker,
    stateDir,
    store: customStore,
    ttlMs,
    ...cli
  } = options;
  const store =
    customStore ??
    createFileStore({ dir: stateDir ?? "~/.ai-kit/cli-" + encodeURIComponent(name) });
  const issuer = oauth?.issuer ?? gateway;
  const resource = oauth?.resource ?? gateway;
  const authManager = createOAuth21Manager({
    ...oauth,
    namespace:
      oauth?.namespace ?? JSON.stringify([name, gateway, issuer, resource, oauth?.clientId]),
    issuer,
    resource,
    store,
    fetch,
    openBrowser: typeof cli.openBrowser === "function" ? cli.openBrowser : undefined,
  });
  const runtime = createRuntime({
    catalog: createHttpCatalog({ baseUrl: gateway, cache: store, ttlMs, fetch }),
    plugins,
    invoker,
    auth: authManager.resolver,
    tools,
  });
  return {
    ...createCli({ ...cli, name, runtime, authManager, mcp: cli.mcp ?? true }),
    authManager,
  };
}
