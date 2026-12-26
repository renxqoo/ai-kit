import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { toAiKitError, ValidationError } from "../core/errors/index.js";
import { joinUrl, mergeHeaders } from "../core/http/request.js";
import { createProjectAuth, accountName } from "./project-auth.js";
import { createRuntime } from "../core/runtime/index.js";
import { defineTool } from "../core/tool/define.js";
import { defineHttpService, resolveHttpAuth } from "../core/tool/http-service.js";
import { compileOpenAPI } from "../core/tool/openapi.js";
import { defineResource } from "../core/tool/resource.js";
import type { AnyLocalTool } from "../core/tool/types.js";
import { matchToolRoute, parseGlobalFlags } from "./argv.js";
import { toolFields } from "./fields.js";
import {
  importInput,
  importSpec,
  invalidConfig,
  readConfig,
  parseConfig,
  type ProjectConfig,
} from "./project-config.js";

function projectOptions(argv: readonly string[]) {
  const args: string[] = [];
  const values = new Map<string, string>();
  const trailing = new Set<string>();
  let noEnv = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--") {
      args.push(...argv.slice(i));
      break;
    }
    if (arg === "--no-env" && !args.some((token) => !token.startsWith("-"))) {
      if (noEnv) invalidConfig("Supply --no-env only once");
      noEnv = true;
      continue;
    }
    const match = /^--(env|config|account)(?:=(.*))?$/s.exec(arg);
    const command = args.find((a) => !a.startsWith("-"));
    if (!match || (match[1] === "account" && command && command !== "auth")) {
      args.push(arg);
      continue;
    }
    const key = match[1]!;
    const value = match[2] ?? argv[++i];
    if (!value || (match[2] === undefined && value.startsWith("-")) || values.has(key))
      invalidConfig("Supply --" + key + " once with a value");
    if (command) trailing.add(key);
    values.set(key, value);
  }
  if (noEnv && values.has("env")) invalidConfig("Choose --env or --no-env");
  return {
    args,
    trailing,
    account: values.has("account") ? accountName(values.get("account")!) : undefined,
    path: resolve(values.get("config") ?? "ai-kit.config.json"),
    env: noEnv ? null : (values.get("env") ?? process.env.AI_KIT_ENV),
  };
}

function selectedTarget(config: ProjectConfig, environment?: string) {
  const target = environment === undefined ? config : config.environments?.[environment];
  if (
    !target ||
    (environment !== undefined && !Object.hasOwn(config.environments ?? {}, environment))
  )
    invalidConfig("Unknown environment " + environment);
  return target;
}

function compile(config: ProjectConfig, path: string, environment?: string, account?: string) {
  const target = selectedTarget(config, environment);
  const { baseUrl: targetUrl, healthPath, headers, timeoutMs } = target;
  const authManager = createProjectAuth(target, path, environment, account);
  const { auth } = authManager;
  const servers = new Set<string>();
  function connection(entry: { baseUrl?: string; timeoutMs?: number }) {
    if (
      entry.baseUrl &&
      (auth || headers || environment !== undefined) &&
      targetUrl !== entry.baseUrl
    )
      invalidConfig(
        "Remove per-service baseUrl when using environments, shared headers or credentials",
      );
    const baseUrl = entry.baseUrl ?? targetUrl;
    if (baseUrl) servers.add(baseUrl);
    return { baseUrl, auth, headers, timeoutMs: entry.timeoutMs ?? timeoutMs };
  }
  function localConnection(entry: { baseUrl?: string; timeoutMs?: number }) {
    const settings = connection(entry);
    if (!settings.baseUrl)
      invalidConfig("Set baseUrl in the configuration or select an environment");
    return { ...settings, baseUrl: settings.baseUrl };
  }

  const tools: AnyLocalTool[] = [];
  for (const resource of config.resources ?? [])
    tools.push(...defineResource({ ...resource, ...localConnection(resource) }));
  for (const service of config.services ?? [])
    tools.push(...defineHttpService({ ...service, ...localConnection(service) }));
  for (const entry of config.openapi ?? []) {
    tools.push(
      ...compileOpenAPI(
        { ...entry, ...connection(entry), spec: resolve(dirname(path), entry.spec) },
        (url) => servers.add(url),
        authManager.forOperation,
      ),
    );
  }
  const checker = authManager.doctorAuth();
  if (checker && [...servers].some((url) => url !== targetUrl))
    invalidConfig("Use the same baseUrl for every service when sharing credentials");
  const count = tools.length;
  const doctor = defineTool({
    name: "doctor",
    description: "Validate config and credentials. Add --check to GET the health endpoint",
    input: z.strictObject({ check: z.boolean().optional() }),
    async run(ctx, { check }) {
      if (!count) invalidConfig("No API tools configured. Run ai-kit add <spec> first");
      const credentials = await resolveHttpAuth(checker, ctx);
      const checks = [];
      if (check)
        for (const baseUrl of servers) {
          const url = joinUrl(baseUrl, healthPath ?? "/health");
          const { status } = await ctx.http.get(url, {
            timeoutMs: timeoutMs ?? 5000,
            headers: mergeHeaders(headers, credentials.headers),
            query: credentials.query,
          });
          checks.push({ url, status });
        }
      return {
        data: {
          config: path,
          environment: environment ?? null,
          tools: count,
          credentials: checker ? "configured" : "none",
          checks,
        },
      };
    },
  });
  return { tools, doctor, authManager };
}

function replaceConfig(path: string, previous: string, source: string) {
  const temp = path + "." + randomUUID() + ".tmp";
  writeFileSync(temp, source, { flag: "wx", mode: 0o600 });
  try {
    if (readFileSync(path, "utf8") !== previous)
      invalidConfig("Configuration changed during import. Reload before adding another API");
    renameSync(temp, path);
  } finally {
    if (existsSync(temp)) unlinkSync(temp);
  }
}

function projectCommands(
  path: string,
  current: ReturnType<typeof readConfig> | undefined,
  env?: string,
) {
  const init = defineTool({
    name: "init",
    description: "Create a new config without overwriting an existing file",
    input: z.strictObject({ baseUrl: z.string().url().optional() }),
    policy: { mode: "write" },
    run(_ctx, { baseUrl }) {
      if (existsSync(path)) invalidConfig("Configuration already exists at " + path);
      const source =
        JSON.stringify({ baseUrl, resources: [], services: [], openapi: [] }, null, 2) + "\n";
      configInput(() => parseConfig(path, source));
      writeFileSync(path, source, { flag: "wx", mode: 0o600 });
      return { data: { config: path } };
    },
  });
  const add = defineTool({
    name: "add",
    description: "Import a local OpenAPI file. Limit operation IDs with --include id1,id2",
    input: importInput,
    positionalArgs: ["spec"],
    policy: { mode: "write" },
    run(_ctx, options) {
      if (!current) invalidConfig("Run ai-kit init before adding an API");
      const { entry, source } = configInput(() => {
        const entry = importSpec(path, options);
        const source = current.append(entry);
        // Validate the serialized file and the full catalog before replacing anything.
        const { config } = parseConfig(path, source);
        const { tools, doctor } = compile(config, path, env);
        createRuntime({ tools: [init, add, ...tools, doctor] });
        return { entry, source };
      });
      replaceConfig(path, current.source, source);
      return { data: { config: path, include: entry.include } };
    },
  });
  return [init, add];
}

function configInput<T>(read: () => T): T {
  try {
    return read();
  } catch (cause) {
    if (cause instanceof ValidationError) throw cause;
    const error = toAiKitError(cause);
    throw new ValidationError({ subtype: "invalid_config", message: error.message, cause });
  }
}

export function loadProject(argv: readonly string[]) {
  return configInput(() => {
    const { args, path, env, trailing, account } = projectOptions(argv);
    const current = existsSync(path) ? readConfig(path) : undefined;
    const config = current?.config ?? {};
    const environment = env === null ? undefined : (env ?? config.defaultEnv);
    const { rest, help, version } = parseGlobalFlags(args);
    // Revoking credentials should still work when an imported spec is unavailable.
    if (rest[0] === "auth" && rest[1] === "logout") {
      const authManager = createProjectAuth(
        selectedTarget(config, environment),
        path,
        environment,
        account,
      );
      return {
        args,
        authManager,
        runtime: createRuntime({ tools: [], auth: authManager.resolver }),
      };
    }
    // Project management is local to the CLI. Keep it out of the MCP runtime
    // entirely, including direct calls and invoke_tool in adaptive mode.
    if (rest[0] === "mcp" && !help && !version) {
      // Removing or inspecting an existing entry must work after its spec is gone.
      const metadataOnly =
        rest[1] === "uninstall" ||
        rest[1] === "status" ||
        rest.includes("--help") ||
        rest.includes("-h");
      const compiled = metadataOnly ? undefined : compile(config, path, environment, account);
      const api = compiled?.tools ?? [];
      if (!api.length && !metadataOnly)
        invalidConfig(
          current
            ? "No API tools configured. Run ai-kit add <spec> first"
            : "Run ai-kit init and ai-kit add <spec> before starting MCP",
        );
      // Desktop processes may have a different AI_KIT_ENV, including when
      // the issuing shell used the project's top-level endpoint.
      const selection =
        environment === undefined
          ? ["--no-env"]
          : environment.startsWith("-")
            ? ["--env=" + environment]
            : ["--env", environment];
      return {
        args,
        runtime: createRuntime({ tools: api, auth: compiled?.authManager.resolver }),
        mcp: {
          ...config.mcp,
          launchArgs: ["--config", path, ...selection, ...(account ? ["--account", account] : [])],
        },
      };
    }
    const { tools: api, doctor, authManager } = compile(config, path, environment, account);
    const tools = [...projectCommands(path, current, environment), ...api, doctor];
    if (trailing.size) {
      const match = matchToolRoute(
        rest,
        tools.map((t) => t.descriptor),
      );
      if (match)
        for (const key of trailing) {
          if (toolFields(match.tool).flags.has(key))
            invalidConfig(
              "Ambiguous --" +
                key +
                ". Select the project before the command and supply the business field via --input",
            );
        }
    }
    return { args, authManager, runtime: createRuntime({ tools, auth: authManager.resolver }) };
  });
}
