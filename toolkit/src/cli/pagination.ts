import { ApiError } from "../core/errors/index.js";
import type { InvokeRequest, ToolRuntime } from "../core/runtime/index.js";
import type { ToolOutput } from "../core/tool/contract-entry.js";

function invalidPage() {
  return new ApiError({
    subtype: "invalid_pagination",
    message: "Expected an array and a fresh nextToken on each incomplete page",
    hint: "Omit --all to inspect a single page with --json",
  });
}

/** Reuse the exact read descriptor, filter and cancellation signal on every page. */
export async function invokeCli(
  runtime: ToolRuntime,
  request: InvokeRequest,
  limit?: number,
): Promise<ToolOutput> {
  const first = await runtime.invoke(request);
  if (!first.ok) throw first.error;
  if (!limit) return first;

  const data: unknown[] = [];
  const seen = new Set([request.input?.nextToken]);
  const total = first.meta?.pagination?.total;
  let page: ToolOutput = first;
  while (true) {
    const pagination = page.meta?.pagination;
    if (!Array.isArray(page.data) || typeof pagination?.complete !== "boolean") throw invalidPage();
    for (const item of page.data) data.push(item);
    const { complete, nextToken } = pagination;
    if (!complete && (typeof nextToken !== "string" || !nextToken || seen.has(nextToken)))
      throw invalidPage();
    if (complete || seen.size >= limit) {
      return {
        data,
        meta: {
          ...page.meta,
          count: data.length,
          pagination: {
            ...(total !== undefined ? { total } : {}),
            ...pagination,
          },
        },
      };
    }
    seen.add(nextToken);
    const next = await runtime.invoke({ ...request, input: { ...request.input, nextToken } });
    if (!next.ok) throw next.error;
    page = next;
  }
}
