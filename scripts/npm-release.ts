import { strict as assert } from "node:assert";
import { parseArgs } from "node:util";

export function parseReleaseArgs(args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { publish: { type: "boolean" }, "dry-run": { type: "boolean" } },
  });
  const [action] = positionals;
  assert(
    action && ["pack", "verify", "release"].includes(action) && positionals.length === 1,
    "Expected pack, verify or release",
  );
  assert(
    action === "release" || (!values.publish && !values["dry-run"]),
    "Release flags require release",
  );
  assert(!(values.publish && values["dry-run"]), "Choose either --publish or --dry-run");
  return { action, publish: values.publish === true };
}

// Resolve the entire plan before the first upload. A retry skips only byte-identical versions.
export function planRelease<T extends { name: string; version: string; integrity: string }>(
  artifacts: T[],
  lookup: (id: string) => string | undefined,
): T[] {
  return artifacts.filter(({ name, version, integrity }) => {
    const id = name + "@" + version;
    const published = lookup(id);
    if (published === undefined) return true;
    assert.equal(
      published,
      integrity,
      `${id} already exists with different contents. Bump its version.`,
    );
    return false;
  });
}
