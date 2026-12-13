import { expect, it } from "bun:test";
import { join, posix, relative, resolve, sep } from "node:path";

const root = join(import.meta.dir, "../../../../..");
const layers: Record<string, number> = {
  errors: 1,
  store: 1,
  http: 2,
  tool: 2,
  auth: 3,
  catalog: 3,
  runtime: 3,
};

// Bun reports metafile paths relative to the test runner's working directory.
async function buildGraph(entries: string[]) {
  const build = await Bun.build({
    root,
    target: "bun",
    metafile: true,
    entrypoints: entries.map((entry) => join(root, entry)),
  });
  const normalize = (file: string) => relative(root, resolve(file)).split(sep).join("/");
  const graph = new Map<string, string[]>();
  for (const [file, input] of Object.entries(build.metafile!.inputs)) {
    graph.set(
      normalize(file),
      input.imports.map((edge) => (edge.external ? edge.path : normalize(edge.path))),
    );
  }
  return graph;
}

it("the shipped SDK dependency graph is acyclic and every core edge stays within or below its layer", async () => {
  const entries: string[] = [];
  for (const pkg of ["core", "cli", "mcp"]) {
    const dir = "packages/" + pkg;
    const manifest = await Bun.file(join(root, dir, "package.json")).json();
    for (const entry of Object.values<string>(manifest.exports)) {
      entries.push(posix.join(dir, entry));
    }
  }
  const graph = await buildGraph(entries);
  const visiting = new Set<string>();
  const visited = new Set<string>();
  function visit(file: string) {
    if (visited.has(file)) return;
    if (visiting.has(file)) throw new Error("Import cycle: " + [...visiting, file].join(" -> "));
    visiting.add(file);
    const from = file.match(/^packages\/core\/src\/(\w+)\//)?.[1];
    for (const path of graph.get(file)!) {
      if (!path.startsWith("packages/")) continue;
      if (from) {
        const target = path.match(/^packages\/core\/src\/(\w+)\//)?.[1];
        expect(layers[target ?? ""], file + " -> " + path).toBeLessThanOrEqual(layers[from]!);
      }
      visit(path);
    }
    visiting.delete(file);
    visited.add(file);
  }
  for (const entry of entries) visit(entry);
});

it("the remote example loads only stateless ai-kit modules", async () => {
  const graph = await buildGraph(["examples/remote-mcp-server/src/index.ts"]);
  expect(graph.has("packages/core/src/runtime/engine.ts")).toBe(true);
  for (const [file, imports] of graph) {
    if (!file.startsWith("packages/")) continue;
    expect(file).not.toMatch(
      /\/(?:store\/(?:file-store|sqlite-lock|key-digest|local)|auth\/(?:session|client|callback-server)|tool\/(?:define|task))\.ts$/,
    );
    for (const path of imports) {
      expect(path).not.toMatch(
        /^(?:node:)?fs(?:\/|$)|^(?:bun:)?sqlite$|(?:^|\/)node_modules\/zod\//,
      );
    }
  }
});
