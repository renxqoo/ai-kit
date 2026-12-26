import { expect } from "bun:test";
import { type ToolMeta } from "@myriosx/toolkit/core";
import { type HttpMcpController } from "../index.js";

export const app = { name: "dispatch", version: "1" };
export const endpoint = "http://127.0.0.1/mcp";

export function post(
  mcp: HttpMcpController,
  method: string,
  params: Record<string, unknown> = {},
  sessionId?: string,
  id = 1,
) {
  return mcp.fetch(
    new Request(endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(sessionId ? { "mcp-session-id": sessionId } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    }),
  );
}

export async function call(
  mcp: HttpMcpController,
  name: string,
  args: Record<string, unknown> = {},
) {
  const response = await post(mcp, "tools/call", { name, arguments: args });
  const { result } = (await response.json()) as {
    result: {
      isError?: boolean;
      structuredContent: {
        data?: unknown;
        error?: { subtype: string };
        meta?: ToolMeta;
      };
    };
  };
  expect(Boolean(result.isError)).toBe(Boolean(result.structuredContent.error));
  return result.structuredContent;
}

export async function list(mcp: HttpMcpController) {
  const response = await post(mcp, "tools/list");
  const { result } = (await response.json()) as {
    result?: { tools: { name: string; inputSchema: Record<string, unknown> }[] };
  };
  return result?.tools;
}
