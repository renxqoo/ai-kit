import type * as z from "zod";
import type { HttpMethod, ToolHttpClient } from "../http/types.js";

export type JsonSchema = Record<string, unknown>;

export type StructuredData = Record<string, unknown> | readonly unknown[] | null;

export type InvocationChannel = "cli" | "mcp-stdio" | "mcp-http" | "sdk";

export interface PaginationMeta {
  complete: boolean;
  nextToken?: string;
  total?: number;
}

export interface ToolMeta {
  count?: number;
  pagination?: PaginationMeta;
  catalogVersion?: string;
  dryRun?: boolean;
  [key: string]: unknown;
}

export interface ToolOutput<T extends StructuredData = StructuredData> {
  data: T;
  meta?: ToolMeta;
}

export interface ReadPolicy {
  mode: "read";
}

export interface WritePolicy {
  mode: "write";
  confirmation?: "required" | "none";
  idempotency?: "required" | "optional";
  idempotencyHeader?: string;
  dryRun?: boolean;
  sensitiveFields?: readonly `/${string}`[];
}

export type ToolPolicy = ReadPolicy | WritePolicy;

/** Optional declarative REST binding when a gateway exposes raw REST instead of unified /invoke. */
export interface RemoteHttpBinding {
  method: HttpMethod;
  /** Relative path template starting with `/`, supporting `{param}` substitution, e.g. `/orders/{id}`. */
  path: string;
  /** Where non-path input fields go. Defaults to `query` for GET/DELETE and `body` otherwise. */
  payload?: "query" | "body";
}

/** Pure serializable tool contract shared across CLI, Local MCP, Remote MCP, and Gateway catalogs. */
export interface ToolDescriptor {
  /** Canonical tool identifier, e.g. `orders.list` or `ping`. */
  name: string;
  /** Logical domain/namespace for grouping and filtering, e.g. `orders`. */
  group?: string;
  description: string;
  inputSchema: JsonSchema;
  policy: ToolPolicy;
  source: "remote" | "local";
  examples?: readonly Record<string, unknown>[];
  usageHint?: string;
  /** Optional CLI positional field names (for local tools). */
  positionalArgs?: readonly string[];
  /** Optional declarative HTTP binding for gateways without a unified invoke endpoint. */
  http?: RemoteHttpBinding;
  /** When a runtime has a required AuthResolver, local tools require auth by default (fail-closed); set `false` explicitly to allow offline/unauthenticated runs. */
  requireAuth?: boolean;
}

export interface AuthIdentity {
  subject: string;
  token: string;
  name?: string;
  email?: string;
  scopes?: readonly string[];
  expiresAt?: number;
  sessionId?: string;
}

export interface ToolExecutionContext {
  readonly http: ToolHttpClient;
  readonly auth: AuthIdentity | null;
  readonly channel: InvocationChannel;
  readonly dryRun: boolean;
  readonly idempotencyKey?: string;
  readonly signal?: AbortSignal;
  readonly traceId: string;
}

export type LocalToolHandler<Input, Output extends StructuredData = StructuredData> = (
  ctx: ToolExecutionContext,
  input: Input,
) => Promise<ToolOutput<Output>> | ToolOutput<Output>;

export interface RegisteredLocalTool<
  Input = Record<string, unknown>,
  Output extends StructuredData = StructuredData,
> {
  readonly descriptor: ToolDescriptor;
  readonly schema?: z.ZodObject;
  readonly run: LocalToolHandler<Input, Output>;
  readonly dryRunPreview?: LocalToolHandler<Input, StructuredData>;
}

/** Type-erased local tool accepted by runtime registration lists without using `any`. */
export type AnyLocalTool = RegisteredLocalTool<never, StructuredData>;
