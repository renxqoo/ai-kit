import { z } from "zod";
import { changes, id, limit, query, user } from "./schema.js";

const page = z.strictObject({
  q: query.optional(),
  limit: z.coerce.number().pipe(limit).default(20),
  cursor: id.optional(),
});
const badInput = () => Response.json({ message: "Invalid user request" }, { status: 400 });
const missing = () => Response.json({ message: "User not found" }, { status: 404 });

// Loopback fixture only. Every server starts with the same single user.
export function createUsersHandler() {
  const users = new Map([["42", { id: "42", name: "Ada", email: "ada@example.com" }]]);
  let lastId = 42;
  return async (req: Request) => {
    const url = new URL(req.url);
    if (url.pathname === "/users") {
      if (req.method === "GET") {
        const parsed = page.safeParse(Object.fromEntries(url.searchParams));
        if (!parsed.success) return badInput();
        const { q, limit, cursor } = parsed.data;
        const matches = [...users.values()].filter(
          (row) =>
            (!cursor || Number(row.id) > Number(cursor)) &&
            (!q || row.name.toLowerCase().includes(q.toLowerCase())),
        );
        const items = matches.slice(0, limit);
        return Response.json({
          items,
          nextCursor: matches.length > limit ? items.at(-1)?.id : null,
        });
      }
      if (req.method === "POST") {
        const input = user.safeParse(await req.json().catch(() => null));
        if (!input.success) return badInput();
        const row = { id: String(++lastId), ...input.data };
        users.set(row.id, row);
        return Response.json(row, { status: 201 });
      }
      return new Response(null, { status: 405 });
    }
    const key = /^\/users\/(\d+)$/.exec(url.pathname)?.[1];
    if (!key) return missing();
    if (req.method === "PATCH") {
      const patch = changes.safeParse(await req.json().catch(() => null));
      if (!patch.success) return badInput();
      const previous = users.get(key);
      if (!previous) return missing();
      const row = { ...previous, ...patch.data };
      users.set(key, row);
      return Response.json(row);
    }
    const row = users.get(key);
    if (!row) return missing();
    if (req.method === "GET") return Response.json(row);
    if (req.method === "DELETE") {
      users.delete(key);
      return new Response(null, { status: 204 });
    }
    return new Response(null, { status: 405 });
  };
}

if (import.meta.main) {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 8788,
    fetch: createUsersHandler(),
  });
  console.log("In-memory users API listening on " + server.url);
}
