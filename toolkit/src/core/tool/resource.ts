import * as z from "zod";
import { ValidationError } from "../errors/index.js";
import { compileToolInput } from "./define.js";
import { assertValidToolName } from "./contract.js";
import {
  defineHttpService,
  type HttpServiceOperation,
  type HttpServiceOptions,
} from "./http-service.js";
import { assertNoUnsafeKeys, isPlainRecord } from "./json.js";
import { assertInputSchema } from "./schema-compiler.js";
import { schemasAtValue, schemaNodes, relocateSchema } from "./schema.js";
import type { JsonSchema, RegisteredLocalTool } from "./types.js";

const methods = {
  list: "GET",
  get: "GET",
  create: "POST",
  update: "PATCH",
  delete: "DELETE",
} as const;
type Action = keyof typeof methods;

export interface ResourceOptions extends Omit<
  HttpServiceOptions,
  "operations" | "baseUrl" | "name"
> {
  name: string;
  path: string;
  /** Defaults to API_BASE_URL for a CLI configured through its environment. */
  baseUrl?: string;
  schema: z.ZodObject | JsonSchema;
  idField?: string;
  /** Set false when the executable itself is named after this resource. */
  namespace?: boolean;
  operations?: Partial<Record<Action, Partial<HttpServiceOperation> | false>>;
}

function invalid(message: string): never {
  throw new ValidationError({ subtype: "invalid_resource", message });
}

function resourceInputs(schema: ResourceOptions["schema"], id: string, name: string) {
  const object = schema instanceof z.ZodObject ? schema : undefined;
  if (object?.def.checks?.length)
    invalid("Supply cross-field checks on individual operation inputs");
  const root = object ? compileToolInput(name, object) : schema;
  assertNoUnsafeKeys(root);
  assertInputSchema(root, name);
  const { properties, required = [] } = root;
  if (
    !isPlainRecord(properties) ||
    !Object.hasOwn(properties, id) ||
    !Array.isArray(required) ||
    required.some((key) => !Object.hasOwn(properties, key))
  )
    invalid("Declare the identifier and all required properties in the resource schema");
  for (const key of Object.keys(root)) {
    if (
      ![
        "type",
        "properties",
        "required",
        "additionalProperties",
        "$defs",
        "$schema",
        "title",
        "description",
      ].includes(key)
    )
      invalid("Use operation inputs for object constraint " + key);
  }
  if (root.additionalProperties !== undefined && root.additionalProperties !== false)
    invalid("A resource must have a fixed set of fields");
  const writable = Object.keys(properties).filter(
    (key) =>
      key !== id &&
      !(
        isPlainRecord(properties[key]) &&
        [...schemasAtValue(root, properties[key], false)].some((node) => node.readOnly === true)
      ),
  );
  // A projection drops keys and changes required fields. Keep references to
  // the original resource, including recursive children, independent of it.
  const needsRoot =
    !object &&
    [...schemaNodes(root)].some(
      (node) => typeof node.$ref === "string" && !node.$ref.startsWith("#/$defs/"),
    );
  const original = needsRoot ? relocateSchema(root, "#/$defs/resource") : undefined;
  const projected = original ? (original.properties as JsonSchema) : properties;
  const definitions = original ? { resource: original } : root.$defs;
  return (action: Exclude<Action, "list">) => {
    const keys = action === "create" ? writable : action === "update" ? [id, ...writable] : [id];
    if (object) {
      const shape: Record<string, z.ZodType> = {};
      for (const key of keys) {
        const field = object.shape[key] as z.ZodType;
        // An omitted PATCH field must not acquire a create-time default.
        shape[key] =
          key === id
            ? field.nonoptional()
            : action === "update"
              ? field.nonoptional().optional()
              : field;
      }
      const input = z.strictObject(shape);
      return { input: action === "update" ? input.meta({ minProperties: 2 }) : input };
    }
    return {
      inputSchema: {
        type: "object",
        additionalProperties: false,
        ...(definitions ? { $defs: definitions } : {}),
        properties: Object.fromEntries(keys.map((key) => [key, projected[key]])),
        required: action === "create" ? required.filter((key) => writable.includes(key)) : [id],
        ...(action === "update" ? { minProperties: 2 } : {}),
      },
    };
  };
}

/** Compile CRUD conventions into the same local tools as a handwritten HTTP service. */
export function defineResource(options: ResourceOptions): RegisteredLocalTool[] {
  const {
    name,
    path,
    schema,
    idField: id = "id",
    namespace = true,
    operations: overrides,
    ...settings
  } = options;
  assertValidToolName(name);
  const baseUrl = options.baseUrl ?? process.env.API_BASE_URL;
  if (!baseUrl) invalid("Set baseUrl or API_BASE_URL for " + name);
  if (!/^\/[^{}/][^{}]*$/.test(path) || path.endsWith("/") || !/^[\w.-]+$/.test(id))
    invalid("Supply a collection path such as /users and a valid idField");
  for (const key of Object.keys(overrides ?? {}))
    if (!Object.hasOwn(methods, key)) invalid("Unknown resource operation " + key);
  const inputs = resourceInputs(schema, id, name);
  const operations: Record<string, HttpServiceOperation> = {};
  for (const action of Object.keys(methods) as Action[]) {
    const override = overrides?.[action];
    if (override === false) continue;
    const item = action !== "list" && action !== "create";
    const method = override?.method ?? methods[action];
    const paging = override?.pagination ?? settings.pagination;
    const fields =
      override?.input || override?.inputSchema
        ? {}
        : action === "list"
          ? {
              input: z.strictObject({
                q: z.string().optional(),
                limit: z.int().positive().optional(),
                ...(paging ? { nextToken: z.string().min(1).optional() } : {}),
              }),
            }
          : inputs(action);
    operations[action] = {
      method,
      path: item ? path + "/{" + id + "}" : path,
      ...(item ? { positionalArgs: [id] } : {}),
      ...fields,
      ...override,
    };
  }
  return defineHttpService({
    ...settings,
    baseUrl,
    name: namespace ? name : undefined,
    operations,
  });
}
