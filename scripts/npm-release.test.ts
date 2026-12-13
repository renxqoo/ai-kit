import { expect, test } from "bun:test";
import { parseReleaseArgs, planRelease } from "./npm-release.js";

test("only an explicit release --publish can upload", () => {
  for (const action of ["pack", "verify", "release"]) {
    expect(parseReleaseArgs([action]).publish).toBe(false);
    expect(() => parseReleaseArgs([action, "--publish", "--dry-run"])).toThrow();
    if (action !== "release") expect(() => parseReleaseArgs([action, "--publish"])).toThrow();
  }
  expect(parseReleaseArgs(["release", "--dry-run"]).publish).toBe(false);
  expect(parseReleaseArgs(["release", "--publish"]).publish).toBe(true);
  expect(() => parseReleaseArgs(["release", "--publish", "extra"])).toThrow();
  expect(() => parseReleaseArgs(["release", "--publish", "--dryrun"])).toThrow();
});

test("all 27 registry states preserve dependency order or reject the whole release", () => {
  const packages = ["core", "mcp", "cli"].map((name) => ({
    name,
    version: "1.0.0",
    integrity: "sha512-" + name,
  }));
  for (let state = 0; state < 27; state++) {
    const published = new Map<string, string>();
    const pending = [];
    let conflict = false;
    for (const [i, pkg] of packages.entries()) {
      const status = Math.floor(state / 3 ** i) % 3;
      if (status === 0) pending.push(pkg);
      else published.set(pkg.name + "@" + pkg.version, status === 1 ? pkg.integrity : "other");
      if (status === 2) conflict = true;
    }
    const plan = () => planRelease(packages, (id) => published.get(id));
    if (conflict) expect(plan).toThrow("already exists");
    else expect(plan()).toEqual(pending);
  }
  expect(() =>
    planRelease(packages, () => {
      throw new Error("offline");
    }),
  ).toThrow("offline");
});
