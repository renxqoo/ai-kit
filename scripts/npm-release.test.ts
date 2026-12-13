import { expect, test } from "bun:test";
import { parseReleaseArgs, shouldPublish } from "./npm-release.js";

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

test("one toolkit archive can be published once, retried unchanged or rejected on conflict", () => {
  for (const version of ["0.1.0", "1.0.0", "1.2.3-beta.1"]) {
    const artifact = { name: "@myriosx/toolkit", version, integrity: "sha512-original" };
    const lookup = (integrity?: string) => (id: string) => {
      expect(id).toBe(`@myriosx/toolkit@${version}`);
      return integrity;
    };
    expect(shouldPublish(artifact, lookup())).toBe(true);
    expect(shouldPublish(artifact, lookup(artifact.integrity))).toBe(false);
    expect(() => shouldPublish(artifact, lookup("sha512-other"))).toThrow("already exists");
    expect(() =>
      shouldPublish(artifact, () => {
        throw new Error("offline");
      }),
    ).toThrow("offline");
  }
});
