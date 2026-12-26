import {
  isPlainRecord,
  schemasAtValue,
  redactSensitive,
  type ToolDescriptor,
  type JsonSchema,
} from "../core/tool/contract-entry.js";

import { objectFields, toolFields } from "./fields.js";
export const EMAIL_EXAMPLE = "ada@example.com";

export function sampleInputs(tool: ToolDescriptor) {
  const masks = tool.policy.mode === "write" ? tool.policy.sensitiveFields : undefined;
  if (tool.examples?.length)
    return tool.examples.slice(0, 3).map((example) => redactSensitive(example, masks));
  const { properties, schemaFor, required } = toolFields(tool);
  const names = Object.keys(properties);
  const keys = [
    ...required,
    ...names.filter((name) => !required.has(name) && name !== "nextToken"),
  ].slice(0, 16);
  const generated = Object.fromEntries(
    keys.map((key) => [key, exampleValue(tool.inputSchema, schemaFor(key).schema, key)]),
  );
  const safe = redactSensitive(generated, masks);
  if (isPlainRecord(safe)) {
    // A synthetic address is safe to show and still passes email validation.
    for (const key of keys) if (generated[key] === EMAIL_EXAMPLE) safe[key] = EMAIL_EXAMPLE;
  }
  return [safe];
}

function exampleValue(root: JsonSchema, field: JsonSchema, key: string, depth = 0): unknown {
  if (depth > 3) return null;
  const candidates = [...schemasAtValue(root, field)];
  for (const node of candidates) {
    if (Object.hasOwn(node, "const")) return node.const;
    if (Array.isArray(node.enum) && node.enum.length) return node.enum[0];
    if (node.format === "email") return EMAIL_EXAMPLE;
    if (node.format === "date") return "2026-01-01";
    if (node.format === "date-time") return "2026-01-01T00:00:00Z";
    if (node.format === "uuid") return "00000000-0000-4000-8000-000000000001";
  }
  for (const node of candidates) {
    if (node.type === "boolean") return true;
    if (node.type === "number" || node.type === "integer")
      return typeof node.minimum === "number" ? node.minimum : 1;
    if (node.type === "array")
      return isPlainRecord(node.items) ? [exampleValue(root, node.items, key, depth + 1)] : [];
    if (isPlainRecord(node.properties)) {
      // Merge unconditional declarations for the same object. When only an
      // alternative declares properties, sample that alternative on its own.
      const shape = schemasAtValue(root, field, false).has(node) ? field : node;
      const { properties, required, schemaFor } = objectFields(root, shape);
      const names = Object.keys(properties);
      const ordered = [
        ...names.filter((name) => required.has(name)),
        ...names.filter((name) => !required.has(name)),
      ];
      return Object.fromEntries(
        ordered
          .slice(0, 8)
          .map((name) => [name, exampleValue(root, schemaFor(name).schema, name, depth + 1)]),
      );
    }
  }
  if (/id$/i.test(key)) return "42";
  if (/email/i.test(key)) return EMAIL_EXAMPLE;
  if (/name/i.test(key)) return "Ada";
  return "example";
}
