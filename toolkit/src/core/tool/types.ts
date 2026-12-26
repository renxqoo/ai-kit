import type * as z from "zod";
import type { HttpMethod, ToolHttpClient } from "../http/types.js";
import type { ExecutionLimit } from "./deadline.js";
import type { TaskProgress } from "./outcome.js";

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

/** The runtime snapshots both fields as JSON after the final afterInvoke hook. */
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
  /** Opt in only when the provider deduplicates every side effect by the required key. */
  retryOn401?: boolean;
  dryRun?: boolean;
  sensitiveFields?: readonly `/${string}`[];
}

export type ToolPolicy = ReadPolicy | WritePolicy;

/** Optional declarative REST binding when a gateway exposes raw REST instead of unified /invoke. */
export interface RemoteHttpBinding {
  method: HttpMethod;
  /** Relative path template starting with `/`, supporting `{param}` substitution, e.g. `/orders/{id}`. */
  path: string;
  /** GET only supports query. DELETE defaults to query and other methods default to body. */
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
  /** Whether the handler may interact with external systems, independent of dispatch location. */
  openWorld?: boolean;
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
  readonly onProgress?: (event: TaskProgress) => void;
  readonly http: ToolHttpClient;
  readonly maxRequestBytes?: number;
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
  readonly executionLimit?: (input: Input) => ExecutionLimit;
  /** Extra attempts shared by all credentials for one read. Never applies to writes. */
  readonly readRetries?: number;
  readonly run: LocalToolHandler<Input, Output>;
  readonly dryRunPreview?: LocalToolHandler<Input, StructuredData>;
}

/** Type-erased local tool accepted by runtime registration lists without using `any`. */
export type AnyLocalTool = RegisteredLocalTool<never, StructuredData>;
