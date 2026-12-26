import { ApiError, ValidationError } from "../core/errors/index.js";
import type { InvokeRequest, ToolRuntime } from "../core/runtime/index.js";
import type { ToolOutput } from "../core/tool/contract-entry.js";

export const ALL_LIMITS = { defaultPages: 50, maxPages: 100, maxMiB: 16 } as const;
// Count the UTF-8 JSON array, including brackets and separators, across all pages.
const MAX_ARRAY_BYTES = ALL_LIMITS.maxMiB * 1024 * 1024;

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
  let bytes = 2;
  const seen = new Set([request.input?.nextToken]);
  const total = first.meta?.pagination?.total;
  let page: ToolOutput = first;
  while (true) {
    const pagination = page.meta?.pagination;
    if (!Array.isArray(page.data) || typeof pagination?.complete !== "boolean") throw invalidPage();
    for (const item of page.data) {
      bytes += Buffer.byteLength(JSON.stringify(item)) + (data.length ? 1 : 0);
      if (bytes > MAX_ARRAY_BYTES) {
        throw new ValidationError({
          subtype: "payload_too_large",
          message: `Combined --all data exceeds ${ALL_LIMITS.maxMiB} MiB`,
          hint: "Read one page at a time with --json and --next-token",
          details: { param: "--all" },
        });
      }
      data.push(item);
    }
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
