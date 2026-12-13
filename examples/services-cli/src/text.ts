import { Buffer } from "node:buffer";
import { defineService } from "@myriosx/toolkit/cli";

// A real, offline client library. The service chooses the public operations and output shape.
const inputSchema = {
  type: "object",
  properties: { text: { type: "string" } },
  required: ["text"],
  additionalProperties: false,
};
const common = {
  inputSchema,
  positionalArgs: ["text"],
  policy: { mode: "read" },
  openWorld: false,
} as const;

export const text = defineService({
  namespace: "text",
  operations: [
    { ...common, name: "base64", description: "Encode UTF-8 text as Base64", encoding: "base64" },
    { ...common, name: "hex", description: "Encode UTF-8 text as hexadecimal", encoding: "hex" },
  ],
  invoke(operation, input) {
    const bytes = Buffer.from(String(input.text), "utf8");
    return { data: { value: bytes.toString(operation.encoding) } };
  },
});
