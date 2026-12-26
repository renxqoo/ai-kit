import { expect, it } from "bun:test";
import { defineTool, filterToolsByQuery } from "@myriosx/toolkit/core";
import { searchPage } from "../search.js";

const descriptors = Array.from(
  { length: 3000 },
  (_, i) =>
    defineTool({ name: "orders.item" + i, description: "Name " + i, run: () => ({ data: null }) })
      .descriptor,
);
const query = { query: "name", group: "orders", limit: 25 };
it("catalog-scoped searches survive index eviction without pinning stale results", () => {
  const a = { version: "1", tools: Object.freeze(descriptors.slice()) };
  const b = { version: "1", tools: Object.freeze(descriptors.slice().reverse()) };
  const cursor = searchPage(a, query).pagination.nextToken!;
  for (let i = 0; i < 25; i++) searchPage(a, { ...query, query: "name " + i });
  expect(() => searchPage(b, { ...query, cursor })).toThrow();
  expect(() => searchPage({ ...a, version: "2" }, { ...query, cursor })).toThrow();
  let next: string | undefined;
  const found: string[] = [];
  do {
    const result = searchPage(a, { ...query, cursor: next });
    found.push(...result.page.map((t) => t.name));
    next = result.pagination.nextToken;
  } while (next);
  expect(found).toEqual(descriptors.map((t) => t.name));
});
it("mutable descriptors in a frozen array cannot retain stale search membership", () => {
  const first = { ...descriptors[0]! };
  const catalog = { version: "same", tools: Object.freeze([first, ...descriptors.slice(1, 32)]) };
  const cursor = searchPage(catalog, query).pagination.nextToken;
  first.description = "different";
  expect(() => searchPage(catalog, { ...query, cursor })).toThrow();
  expect(searchPage(catalog, query).pagination.total).toBe(31);
});

it("rechecks inherited search fields even when the descriptor is frozen", () => {
  const parent: { group?: string } = {};
  const tool = Object.assign(Object.create(parent), descriptors[0]);
  delete tool.group;
  const catalog = { version: "same", tools: Object.freeze([Object.freeze(tool)]) };
  expect(searchPage(catalog, query).pagination.total).toBe(0);
  parent.group = query.group;
  expect(searchPage(catalog, query).pagination.total).toBe(1);
});

it("every search field follows live getters and inherited values, even on frozen descriptors", () => {
  for (const field of ["name", "group", "description", "usageHint"]) {
    for (const inherited of [false, true]) {
      let value = "apricot";
      const parent = { [field]: value };
      const tool = Object.assign(
        Object.create(inherited ? parent : Object.prototype),
        descriptors[0],
      );
      delete tool[field];
      if (!inherited) Object.defineProperty(tool, field, { get: () => value });
      const catalog = { version: "same", tools: Object.freeze([Object.freeze(tool)]) };
      for (const text of ["apricot", "banana", "apricot"]) {
        value = parent[field] = text;
        for (const term of ["apricot", "banana"]) {
          const result = searchPage(catalog, { query: term, group: "" });
          expect(result.pagination.total, field).toBe(Number(term === text));
        }
      }
    }
  }
});

it("a caller cannot change a cached match or the order of later MCP pages", () => {
  const tools = Object.freeze(descriptors.slice(0, 4));
  const matches = filterToolsByQuery(tools, "name");
  const catalog = { version: "1", tools };
  const first = searchPage(catalog, { ...query, limit: 2 });
  for (const mutation of [
    () => Reflect.deleteProperty(matches, "0"),
    () => Reflect.set(matches, "length", 0),
  ]) {
    mutation();
    expect(filterToolsByQuery(tools, "name")).toEqual(tools);
    const next = searchPage(catalog, { ...query, cursor: first.pagination.nextToken });
    expect([...first.page, ...next.page]).toEqual([...tools]);
  }
});
