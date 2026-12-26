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

it("conditions select exactly one branch and negation inverts only a valid test", async () => {
  const input = { flag: false };
  const yes = { required: ["flag"] };
  const no = { properties: { flag: { const: true } } };
  for (const test of [true, false]) {
    for (const condition of [test, test ? yes : no]) {
      await check({ not: condition }, input, !test);
      for (const then of [true, false, undefined]) {
        for (const otherwise of [true, false, undefined]) {
          const schema = {
            $defs: { condition },
            if: { $ref: "#/$defs/condition" },
            then,
            else: otherwise,
          };
          await check(schema, input, (test ? then : otherwise) ?? true);
          await check({ then, else: otherwise }, input, true);
          await check({ allOf: [{ if: condition }, { then, else: otherwise }] }, input, true);
        }
      }
    }
  }
  for (const $ref of ["#", "#/$defs/missing"]) {
    await check({ not: { $ref } }, input, false);
    await check({ if: { $ref }, else: true }, input, false);
    await check({ dependentSchemas: { flag: { $ref } } }, input, false);
  }
});

it("object size and dependencies use field presence even for false, null or zero values", async () => {
  const entries = [
    ["enabled", false],
    ["from", 0],
    ["to", null],
    ["note", ""],
  ] as const;
  for (let mask = 0; mask < 1 << entries.length; mask++) {
    const fields = entries.filter((_, i) => mask & (1 << i));
    const input = Object.fromEntries(fields);
    await check(
      { minProperties: 1, maxProperties: 3 },
      input,
      fields.length >= 1 && fields.length <= 3,
    );
    await check(
      { dependentRequired: { enabled: ["from", "to"], note: ["to"] } },
      input,
      (!(mask & 1) || (mask & 6) === 6) && (!(mask & 8) || !!(mask & 4)),
    );
    await check(
      {
        $defs: { range: { required: ["from"], properties: { to: { type: "integer" } } } },
        dependentSchemas: { enabled: { $ref: "#/$defs/range" }, note: false },
      },
      input,
      !(mask & 8) && (!(mask & 1) || (mask & 6) === 2),
    );
  }
});

it("names and all matching field schemas apply before the additional property rule", async () => {
  const schema = {
    $defs: { score: { type: "integer", minimum: 0 } },
    properties: { score1: { maximum: 2 }, title: true },
    propertyNames: { pattern: "^[a-z]" },
    patternProperties: {
      "^score": { $ref: "#/$defs/score" },
      "1$": { minimum: 1 },
      "^blocked": false,
    },
  };
  for (const extra of [false, { type: "string" }]) {
    for (const key of ["score", "score1", "score11", "title", "blocked", "other", "Other"]) {
      for (const value of [-1, 0, 1, 2, 3, "1"]) {
        const valid = key.startsWith("score")
          ? typeof value === "number" &&
            value >= (key.endsWith("1") ? 1 : 0) &&
            (key !== "score1" || value <= 2)
          : key === "title" || (key === "other" && !!extra && typeof value === "string");
        await check({ ...schema, additionalProperties: extra }, { [key]: value }, valid);
      }
    }
  }
  await check({ propertyNames: false }, {}, true);
  await check({ propertyNames: false }, { "": 0 }, false);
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
