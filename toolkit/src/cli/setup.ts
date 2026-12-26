import { createOAuth21Manager } from "../core/auth/index.js";
import { createHttpCatalog } from "../core/catalog/index.js";
import { ValidationError } from "../core/errors/index.js";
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

/** Only explicit adapters add a transport to a CLI. */
export function createCli(options: CreateCliOptions | LocalCliOptions): ConfiguredCli {
  const { version = "0.0.0" } = options;
  const runtime =
    options.runtime ??
    createRuntime({
      tools: [...(options.tools ?? []), ...(options.resources?.flat() ?? [])],
      plugins: options.plugins,
      auth: options.authManager?.resolver,
    });
  const { mcp: adapter, startStdioMcp: start, ...cli } = options;
  if (adapter !== undefined && adapter !== false && typeof adapter?.start !== "function")
    throw new ValidationError({
      subtype: "invalid_argument",
      message: "Pass mcp: stdioMcp() from @myriosx/toolkit/mcp/cli to enable MCP.",
    });
  const mcp =
    adapter === false
      ? undefined
      : start
        ? {
            start: ({ signal }: { signal?: AbortSignal }) => start(signal),
            commands: adapter?.commands,
          }
        : adapter;
  return createCliApp({ ...cli, runtime, version, mcp });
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
    ...createCli({ ...cli, name, runtime, authManager }),
    authManager,
  };
}
