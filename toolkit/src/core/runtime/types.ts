import type { AuthResolver } from "../auth/types.js";
import type { CatalogProvider } from "../catalog/types.js";
import type { AiKitError } from "../errors/index.js";
import type { TaskProgress } from "../tool/outcome.js";
import type { HttpObservation } from "../http/client.js";
import type { ToolHttpRequest } from "../http/types.js";
import type {
  AnyLocalTool,
  AuthIdentity,
  InvocationChannel,
  StructuredData,
  ToolDescriptor,
  ToolExecutionContext,
  ToolMeta,
  ToolOutput,
} from "../tool/types.js";

export interface InvokeRequest {
  onHttp?: (event: HttpObservation) => void;
  onProgress?: (event: TaskProgress) => void;
  tool: string;
  input?: Record<string, unknown>;
  /** Optional pre-resolved descriptor from a recent catalog lookup to avoid double-fetching. */
  descriptor?: ToolDescriptor;
  catalogVersion?: string;
  /** Preserve the cause of a partial listing when using a pre-resolved local descriptor. */
  offlineError?: AiKitError;
  /** Override the runtime's default AuthResolver for this call (used by multi-tenant Remote MCP). */
  auth?: AuthResolver;
  channel?: InvocationChannel;
  dryRun?: boolean;
  confirmed?: boolean;
  idempotencyKey?: string;
  signal?: AbortSignal;
  traceId?: string;
}

export type InvokeResult<T extends StructuredData = StructuredData> =
  | { ok: true; tool: string; data: T; meta?: ToolMeta }
  | { ok: false; tool: string; error: AiKitError };

export interface RemoteInvokeContext extends ToolExecutionContext {
  readonly catalogVersion?: string;
}

export interface RemoteInvoker {
  invoke(
    tool: ToolDescriptor,
    input: Record<string, unknown>,
    ctx: RemoteInvokeContext,
  ): Promise<ToolOutput>;
}

export interface InvokeHookEvent {
  readonly tool: ToolDescriptor;
  readonly redactedInput: unknown;
  readonly channel: InvocationChannel;
  readonly dryRun: boolean;
  readonly traceId: string;
  readonly auth: AuthIdentity | null;
}

/** A terminal event omitting request/response bodies, credentials and free-form error messages. */
export interface InvocationRecord {
  readonly tool: string;
  readonly channel: InvocationChannel;
  readonly traceId: string;
  readonly subject: string | null;
  readonly dryRun: boolean;
  readonly startedAt: string;
  readonly durationMs: number;
  /** Dispatches including read retries and replays after refreshing credentials. */
  readonly attempts: number;
  readonly ok: boolean;
  readonly error?: Pick<AiKitError, "category" | "subtype">;
}

export interface RuntimePlugin {
  readonly name: string;
  /** Each observer runs independently with a 1000 ms default wait limit. */
  settleTimeoutMs?: number;
  /** Best-effort observation once per invocation, including validation and policy failures. */
  onSettled?(record: InvocationRecord, signal: AbortSignal): Promise<void> | void;
  /** Authorize each attempt, including the refreshed identity after a retryable 401. */
  beforeInvoke?(event: InvokeHookEvent): Promise<void> | void;
  beforeHttp?(
    request: Readonly<ToolHttpRequest>,
    event: InvokeHookEvent,
  ): Promise<ToolHttpRequest> | ToolHttpRequest;
  afterInvoke?(
    output: ToolOutput,
    event: InvokeHookEvent,
  ): Promise<ToolOutput | void> | ToolOutput | void;
  onError?(error: AiKitError, event: InvokeHookEvent): Promise<void> | void;
}

export interface CreateRuntimeOptions {
  baseUrl?: string;
  timeoutMs?: number;
  /** Concurrent invocations per runtime. Defaults to 512. */
  maxConcurrentInvocations?: number;
  /** UTF-8 JSON input bytes, excluding local file contents. Defaults to 24 MiB. */
  maxInputBytes?: number;
  /** Outbound HTTP body, including all parts. Defaults to 256 MiB. */
  maxRequestBytes?: number;
  maxResponseBytes?: number;
  fetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  tools?: readonly AnyLocalTool[];
  catalog?: CatalogProvider;
  invoker?: RemoteInvoker;
  auth?: AuthResolver;
  plugins?: readonly RuntimePlugin[];
}

export interface ToolRuntime {
  readonly catalog: CatalogProvider;
  readonly defaultAuth?: AuthResolver;
  invoke<T extends StructuredData = StructuredData>(
    request: InvokeRequest,
  ): Promise<InvokeResult<T>>;
  listTools(
    auth?: AuthResolver,
    options?: {
      refresh?: boolean;
      signal?: AbortSignal;
      /** Offer offline local tools on auth/network failure. Explicit refresh stays authoritative. */
      allowOffline?: boolean;
    },
  ): Promise<{
    version: string;
    tools: readonly ToolDescriptor[];
    fromCache?: boolean;
    /** Propagate this failure if dispatch cannot be satisfied by the partial listing. */
    offlineError?: AiKitError;
  }>;
  describeTool(
    name: string,
    auth?: AuthResolver,
    options?: { refresh?: boolean; signal?: AbortSignal },
  ): Promise<ToolDescriptor | null>;
  searchTools(
    query: string,
    auth?: AuthResolver,
    options?: { refresh?: boolean; signal?: AbortSignal },
  ): Promise<readonly ToolDescriptor[]>;
  /** Local tools explicitly marked `requireAuth: false` that remain discoverable and executable offline. */
  listLocalOfflineTools(): readonly ToolDescriptor[];
}
