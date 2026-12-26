import type { CallToolResult, Tool as McpTool } from "@modelcontextprotocol/sdk/types.js";
import { selectFromCatalog } from "../core/catalog/index.js";
import { ValidationError } from "../core/errors/index.js";
import { summarizeTools } from "../core/tool/search.js";
import { isPlainRecord } from "../core/tool/contract-entry.js";
import {
  assertOptionalBoolean,
  assertOptionalString,
  META_CONTROLS,
  structuredResult,
  unavailableTool,
  type Dispatch,
  type ToolArguments,
  type ToolList,
} from "./call.js";
import { invalidSearchCursor, SEARCH_PAGE_FIELDS, searchPage } from "./search.js";

export const META_TOOL_SEARCH = "search_tools";
export const META_TOOL_DESCRIBE = "describe_tool";
export const META_TOOL_INVOKE = "invoke_tool";

type MetaToolName = typeof META_TOOL_SEARCH | typeof META_TOOL_DESCRIBE | typeof META_TOOL_INVOKE;
type RoutedCatalog = { listed: ToolList; refreshed: boolean };

export function isMetaTool(name: string): name is MetaToolName {
  return name === META_TOOL_SEARCH || name === META_TOOL_DESCRIBE || name === META_TOOL_INVOKE;
}

const INVOKE_FIELDS = {
  name: { type: "string", description: "Canonical tool name" },
  input: { type: "object", description: "Tool arguments matching describe_tool schema" },
  ...META_CONTROLS,
};

export function buildMetaTools(totalCount: number): McpTool[] {
  return [
    {
      name: META_TOOL_SEARCH,
      description: `Search ${totalCount} tools for the current account. When meta.pagination.complete is false, pass meta.pagination.nextToken as cursor to continue.`,
      inputSchema: {
        type: "object",
        properties: {
          verbose: {
            type: "boolean",
            description: "Include full input schemas, policies, and examples for this page",
          },
          ...SEARCH_PAGE_FIELDS,
          query: { type: "string", description: "Keywords to filter tools by name/description" },
          group: { type: "string", description: "Optional business domain group filter" },
          refresh: { type: "boolean", description: "Force refresh tool catalog from gateway" },
        },
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    {
      name: META_TOOL_DESCRIBE,
      description:
        "Return the complete JSON Schema, write policy, examples, and usage hint for a specific tool name.",
      inputSchema: {
        type: "object",
        properties: {
          name: { type: "string", description: "Canonical tool name returned by search_tools" },
          refresh: { type: "boolean", description: "Force refresh catalog before describing" },
        },
        required: ["name"],
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    {
      name: META_TOOL_INVOKE,
      description:
        "Invoke any enabled tool by canonical name with validated JSON input and write-safety controls.",
      inputSchema: {
        type: "object",
        properties: INVOKE_FIELDS,
        additionalProperties: false,
        required: ["name"],
      },
      annotations: { readOnlyHint: false, openWorldHint: true },
    },
  ];
}

function parseInvocation(args: Record<string, unknown>): ToolArguments {
  for (const key of Object.keys(args)) {
    if (!Object.hasOwn(INVOKE_FIELDS, key)) {
      throw new ValidationError({
        subtype: "invalid_argument",
        message:
          "Unknown invoke_tool argument. Put business fields in input and use dryRun for previews.",
        details: { param: key },
      });
    }
  }
  const input = args.input === undefined ? {} : args.input;
  if (!isPlainRecord(input)) {
    throw new ValidationError({
      subtype: "invalid_argument",
      message: "`input` for invoke_tool must be a JSON object",
      details: { param: "input" },
    });
  }
  return {
    input,
    dryRun: assertOptionalBoolean(args.dryRun, "dryRun"),
    confirmed: assertOptionalBoolean(args.confirmed, "confirmed"),
    idempotencyKey: assertOptionalString(args.idempotencyKey, "idempotencyKey"),
  };
}

export async function dispatchMetaCall(
  method: MetaToolName,
  args: Record<string, unknown>,
  dispatch: Dispatch,
  snapshot?: RoutedCatalog,
): Promise<CallToolResult> {
  const search = method === META_TOOL_SEARCH;
  const invoke = method === META_TOOL_INVOKE;
  const refresh = !invoke && assertOptionalBoolean(args.refresh, "refresh");
  const name = search ? "" : (assertOptionalString(args.name, "name") ?? "").trim();
  if (!search && !name) {
    throw new ValidationError({
      subtype: "missing_required",
      message: `\`name\` is required for ${method}`,
      details: { param: "name" },
    });
  }
  const invocation = invoke ? parseInvocation(args) : undefined;

  // Explicit refresh must not silently return a stale or partial list. Adaptive
  // routing may already have fetched an authoritative snapshot for this call.
  if (refresh && snapshot?.listed.offlineError) throw snapshot.listed.offlineError;
  const useSnapshot =
    snapshot && (snapshot.refreshed || !refresh || snapshot.listed.fromCache === false);
  const initial = useSnapshot ? snapshot.listed : await dispatch.load(refresh);
  if (search) {
    // Explicit refresh may change the mode even if the filtered names stay identical.
    if (!dispatch.usesMeta(initial.tools)) {
      if (args.cursor !== undefined) throw invalidSearchCursor();
      throw unavailableTool(method);
    }
    return formatMetaSearch(initial, args);
  }
  const { listed, match: descriptor } = await selectFromCatalog(
    dispatch.load,
    (tools) => tools.find((tool) => tool.name === name),
    { initial, refresh: refresh || snapshot?.refreshed },
  );
  if (!dispatch.usesMeta(listed.tools)) throw unavailableTool(method);
  if (!descriptor) {
    throw unavailableTool(
      name,
      "Call search_tools with refresh: true to inspect currently enabled tools",
    );
  }
  if (invocation) return dispatch.invoke(listed, descriptor, invocation);
  return structuredResult({ ok: true, tool: META_TOOL_DESCRIBE, data: descriptor });
}

function formatMetaSearch(listed: ToolList, args: Record<string, unknown>): CallToolResult {
  const verbose = assertOptionalBoolean(args.verbose, "verbose");
  const { page, pagination } = searchPage(listed, {
    query: assertOptionalString(args.query, "query") ?? "",
    group: (assertOptionalString(args.group, "group") ?? "").trim(),
    limit: args.limit,
    cursor: assertOptionalString(args.cursor, "cursor"),
  });

  return structuredResult({
    ok: true,
    tool: META_TOOL_SEARCH,
    data: verbose ? page : summarizeTools(page),
    meta: {
      count: page.length,
      pagination,
      catalogVersion: listed.version,
    },
  });
}
