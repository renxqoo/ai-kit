import { expect, it } from "bun:test";
import { validateToolInput, ValidationError, type JsonSchema } from "../../index.js";
import { forAll } from "../pbt.js";

async function check(schema: JsonSchema, value: unknown, valid: boolean) {
  const result = validateToolInput(schema, value);
  if (valid) expect<unknown>(await result).toEqual(value);
  else await expect(result).rejects.toThrow(ValidationError);
}

it("recursive references can descend through children, but cycles on one value fail", async () => {
  const tree = {
    required: ["id"],
    properties: { id: { type: "integer" }, next: { $ref: "#" } },
  };
  await forAll({ runs: 16, seed: 1501 }, async (rng, i) => {
    const leaf: { id: unknown } = { id: rng.int(0, 100) };
    let node: JsonSchema = leaf;
    const defs: JsonSchema = {};
    for (let j = 0; j <= i; j++) {
      node = { id: j, next: node };
      defs[j] = { $ref: `#/$defs/${(j + 1) % (i + 1)}` };
    }
    await check(tree, node, true);
    leaf.id = "wrong type";
    await check(tree, node, false);
    await check({ $defs: defs, $ref: "#/$defs/0" }, node, false);
  });
});

it("local references resolve array indexes and escaped names while enforcing siblings", async () => {
  await forAll({ runs: 20, seed: 1502 }, async (rng) => {
    const k = rng.int(0, 12);
    const n = rng.int(0, 100);
    const allOf: JsonSchema[] = Array.from({ length: k + 1 }, () => ({}));
    allOf[k] = { properties: { "a/b~ c": { type: "integer", minimum: n } } };
    const field = { $ref: `#/allOf/${k}/properties/a~1b~0%20c`, maximum: n + 1 };
    const schema = { allOf, properties: { x: field } };
    for (const x of [n - 1, n, n + 0.5, n + 1, n + 2]) {
      await check(schema, { x }, x === n || x === n + 1);
    }
    for (const index of [`0${k}`, k + 1, "-"]) {
      field.$ref = `#/allOf/${index}/properties/a~1b~0%20c`;
      await check(schema, { x: n }, false);
    }
  });
});

it("JSON Schema length and pattern count Unicode code points", async () => {
  await forAll({ runs: 24, seed: 1503 }, async (rng) => {
    const n = rng.int(1, 15);
    const text =
      "📚" + Array.from({ length: n - 1 }, () => rng.pick(["a", "语", "🦊", "\u0301"])).join("");
    await check({ properties: { text: { minLength: n, maxLength: n } } }, { text }, true);
    await check({ properties: { text: { minLength: n + 1 } } }, { text }, false);
    await check({ properties: { text: { pattern: `^.{${n}}$` } } }, { text }, true);
  });
});

it("boolean subschemas apply to fields, references and array elements including tuple tails", async () => {
  for (const allowed of [true, false]) {
    const schema = { properties: { x: allowed }, additionalProperties: !allowed };
    await check(schema, { x: 1 }, allowed);
    await check(schema, { y: 1 }, !allowed);
    await check({ $defs: { rule: allowed }, $ref: "#/$defs/rule" }, {}, allowed);
    const list = { properties: { xs: { items: allowed } } };
    await check(list, { xs: [] }, true);
    await check(list, { xs: [1] }, allowed);
    const tuple = { properties: { xs: { prefixItems: [{ type: "integer" }], items: allowed } } };
    await check(tuple, { xs: ["x"] }, false);
    await check(tuple, { xs: [1] }, true);
    await check(tuple, { xs: [1, 2] }, allowed);
  }
});

it("allOf, anyOf and oneOf follow their distinct truth tables across schema representations", async () => {
  for (const a of [false, true])
    for (const b of [false, true]) {
      for (const left of [a, { const: { flag: a } }])
        for (const right of [b, { const: { flag: b } }]) {
          const input = { flag: true };
          await check({ allOf: [left, right] }, input, a && b);
          await check({ anyOf: [left, right] }, input, a || b);
          await check({ oneOf: [left, right] }, input, a !== b);
        }
    }
});

it("enum and const compare JSON by value, independent of key order, with object-only tool roots", async () => {
  await forAll({ runs: 20, seed: 1504 }, async (rng) => {
    const pair = [rng.int(1, 99), rng.int(100, 199)];
    const original = { zero: 0, pair };
    for (const schema of [{ enum: [original] }, { const: original }]) {
      await check(schema, { pair: [...pair], zero: -0 }, true);
      await check(schema, { pair: [...pair].reverse(), zero: 0 }, false);
    }
    for (const value of [pair, null, pair[0], rng.bool(), rng.string("ac", 0, 5)]) {
      await check({}, value, false);
    }
  });
});
