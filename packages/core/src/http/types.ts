export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export interface ToolHttpRequest {
  method: HttpMethod;
  path: string;
  query?: Record<string, unknown>;
  headers?: Record<string, string>;
  body?: unknown;
  timeoutMs?: number;
  signal?: AbortSignal;
  allowHttpErrors?: boolean;
  responseType?: "json" | "text" | "bytes";
}

export interface ToolHttpResponse<T = unknown> {
  status: number;
  headers: Record<string, string>;
  data: T;
}

export interface ToolHttpClient {
  request<T = unknown>(options: ToolHttpRequest): Promise<ToolHttpResponse<T>>;
  get<T = unknown>(
    path: string,
    options?: Omit<ToolHttpRequest, "method" | "path" | "body">,
  ): Promise<ToolHttpResponse<T>>;
  post<T = unknown>(
    path: string,
    body?: unknown,
    options?: Omit<ToolHttpRequest, "method" | "path" | "body">,
  ): Promise<ToolHttpResponse<T>>;
  put<T = unknown>(
    path: string,
    body?: unknown,
    options?: Omit<ToolHttpRequest, "method" | "path" | "body">,
  ): Promise<ToolHttpResponse<T>>;
  patch<T = unknown>(
    path: string,
    body?: unknown,
    options?: Omit<ToolHttpRequest, "method" | "path" | "body">,
  ): Promise<ToolHttpResponse<T>>;
  delete<T = unknown>(
    path: string,
    options?: Omit<ToolHttpRequest, "method" | "path">,
  ): Promise<ToolHttpResponse<T>>;
}
