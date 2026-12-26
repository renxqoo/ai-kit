import type { AuthResolveContext } from "../core/auth/types.js";
import type { HttpServiceAuth } from "../core/tool/http-service.js";
import type { OpenAPISecurity } from "../core/tool/openapi.js";
import { missing, transport } from "./auth-endpoint.js";
import { invalidConfig, type ProjectTarget } from "./project-config.js";

/** Only persist the credential destination, never the service or its headers. */
function destination({
  authType = "bearer",
  apiKeyHeader,
  apiKeyQuery,
  cookieName,
}: ProjectTarget) {
  return { authType, apiKeyHeader, apiKeyQuery, cookieName };
}
export type Destination = ReturnType<typeof destination>;

/** Compiled once per project. Credentials are resolved afresh for each invocation. */
export function projectSecurity(target: ProjectTarget, environment?: string) {
  const configured = Boolean(target.authType || target.login || target.tokenEnv || target.oauth);
  const publicTools = new Set<string>();
  const destinations = new Set<string>();
  let inferred: ProjectTarget | undefined;
  const effective = () => inferred ?? target;

  function binding(scheme: ProjectTarget): HttpServiceAuth {
    return {
      type: "custom",
      resolve(ctx) {
        if (!ctx.auth?.token)
          missing("No active credentials for " + (environment ?? "this project"));
        return transport(scheme, ctx.auth.token);
      },
    };
  }
  const auth = configured ? binding(target) : undefined;
  function forOperation(
    tool: string,
    choices: OpenAPISecurity[] | undefined,
    baseUrl: string,
  ): HttpServiceAuth | undefined {
    if (!choices) return auth;
    const explicit = target.authType ?? (target.oauth ? "oauth" : undefined);
    const matching = choices.find(
      (s) => s.authType === explicit || (explicit === "oauth" && s.authType === "bearer"),
    );
    if (!choices.length || (!matching && choices.some((s) => s.authType === "none"))) {
      publicTools.add(tool);
      return;
    }
    if (!target.baseUrl || target.baseUrl !== baseUrl)
      invalidConfig("Set a matching project baseUrl before using OpenAPI credentials");
    if (explicit === "custom") return auth;
    if (explicit && !matching)
      invalidConfig("Configured authType does not match OpenAPI security for " + tool);
    const selected = matching ?? choices.find((s) => s.authType !== "oauth");
    if (!selected || selected.authType === "none")
      invalidConfig("Configure oauth for the selected OpenAPI security scheme");
    if (explicit === "oauth") return auth;
    const scheme = { ...selected, ...target };
    if (selected.authType === "basic" && (target.login || target.tokenEnv))
      invalidConfig("Basic authentication requires username and password credentials");
    if (
      inferred?.authType !== undefined &&
      inferred.authType !== scheme.authType &&
      (inferred.authType === "basic" || scheme.authType === "basic")
    )
      invalidConfig("Use separate projects for Basic and token authentication");
    inferred ??= scheme;
    destinations.add(JSON.stringify(destination(scheme)));
    return binding(scheme);
  }
  const enabled = () => configured || !!inferred;
  return {
    auth,
    forOperation,
    enabled,
    effective,
    type: () =>
      target.oauth ? "oauth" : (effective().authType ?? (configured ? "bearer" : "none")),
    doctorAuth: () => (inferred ? binding(inferred) : auth),
    destination: () => destination(effective()),
    // Adding operations with the same scheme preserves a login. A new destination
    // requires explicit login before the existing secret may be sent there.
    policy: () => JSON.stringify([...destinations].sort()),
    needsIdentity(ctx?: AuthResolveContext) {
      if (!enabled() || ctx?.discovery || ctx?.dryRun) return false;
      const tool = ctx?.tool;
      return !tool || !(publicTools.has(tool) || tool === "init" || tool === "add");
    },
  };
}
