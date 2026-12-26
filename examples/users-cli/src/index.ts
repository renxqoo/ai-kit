import { createCli, defineResource } from "@myriosx/toolkit/cli";
import { z } from "zod";
import { id, limit, query, user } from "./schema.js";

const baseUrl = process.env.USERS_API_BASE;
const token = baseUrl ? process.env.USERS_API_TOKEN : undefined;
const users = defineResource({
  name: "users",
  namespace: false,
  path: "/users",
  baseUrl: baseUrl ?? "http://127.0.0.1:8788",
  auth: token ? { type: "bearer", token } : undefined,
  schema: user.extend({ id }),
  sensitiveFields: ["/email"],
  operations: {
    list: {
      description: "List users, optionally filtered by name",
      input: z.strictObject({
        q: query.optional(),
        limit: limit.optional(),
        nextToken: id.optional(),
      }),
      pagination: { cursor: "cursor", items: "items", nextToken: "nextCursor" },
    },
    get: { description: "Find a user by ID" },
    create: { description: "Create a user with a name and email" },
    update: { description: "Change a user's name or email" },
    delete: { description: "Delete a user by ID" },
  },
});
await createCli({ name: "users", resources: [users] }).run();
