import { describe, expect, it } from "vitest";
import { z } from "zod";
import { ProposalSetSchema } from "@/lib/wiki/planning/outline-schema";
import { ScoutOutputSchema } from "@/lib/wiki/planning/scout-schema";
import { AreaNamesSchema } from "@/lib/wiki/planning/area-naming";
import { CategoryPlanRawSchema } from "@/lib/wiki/categories/category-rollup";
import { JudgePlanRawSchema } from "@/lib/wiki/consolidation/consolidate-judge";
import {
  answerSchemaOf,
  decodeStructuredStdout,
  structuredOutputEnabled,
  toWireSchema,
  type JsonSchema,
} from "./structured-output";

/** A schema shaped like CodeWiki's JSON passes: a discriminated union with a
 * tuple branch, `.default()` and `.optional()` fields, and fine constraints. */
const Reference = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("symbol"), path: z.string().min(1), symbol: z.string().min(1) }),
  z.object({ kind: z.literal("lines"), path: z.string().min(1), lines: z.tuple([z.number().int(), z.number().int()]) }),
  z.object({ kind: z.literal("file"), path: z.string().min(1), note: z.string().optional() }),
]);
const Sample = z.object({
  pages: z
    .array(
      z.object({
        title: z.string().min(1).max(120),
        slug: z.string().regex(/^[a-z-]+$/),
        url: z.string().url().optional(),
        type: z.enum(["flow", "module"]),
        component_index: z.number().int().min(1).optional(),
        parent: z.string().nullable().optional(),
        references: z.array(Reference).default([]),
      }),
    )
    .max(24),
});

function wire(schema: z.ZodType, dialect: "portable" | "openai-strict") {
  const answer = answerSchemaOf(schema);
  if (!answer) throw new Error("no answer schema");
  const result = toWireSchema(answer, dialect);
  if (!result.ok) throw new Error(result.reason);
  return result;
}

/** Every object node of a schema, depth first. */
function objectNodes(node: unknown): JsonSchema[] {
  if (typeof node !== "object" || node === null) return [];
  if (Array.isArray(node)) return node.flatMap(objectNodes);
  const record = node as JsonSchema;
  return [record, ...Object.values(record).flatMap(objectNodes)];
}

/**
 * OpenAI's strict subset, as the Structured Outputs guide states it: every
 * object closed with every property required, and only the keywords this
 * module keeps. A schema failing this would be refused by the provider and
 * fail the whole Codex invocation.
 */
function expectStrictSubset(schema: JsonSchema): void {
  expect(schema.type).toBe("object");
  const allowed = new Set(["type", "properties", "required", "additionalProperties", "items", "enum", "anyOf", "description"]);
  const schemas: JsonSchema[] = [];
  const collect = (node: JsonSchema) => {
    schemas.push(node);
    for (const sub of Object.values((node.properties as Record<string, JsonSchema>) ?? {})) collect(sub);
    if (node.items) collect(node.items as JsonSchema);
    for (const branch of (node.anyOf as JsonSchema[]) ?? []) collect(branch);
  };
  collect(schema);
  for (const node of schemas) {
    for (const key of Object.keys(node)) expect(allowed, `keyword "${key}"`).toContain(key);
    if (node.type === "object") {
      expect(node.additionalProperties).toBe(false);
      expect(node.required).toEqual(Object.keys(node.properties as JsonSchema));
    }
    if (node.type === "array") expect(node.items).toBeTypeOf("object");
    if (!("anyOf" in node)) expect(node.type).toBeTypeOf("string");
  }
}

describe("answerSchemaOf", () => {
  it("describes the schema's input side as draft-07", () => {
    const answer = answerSchemaOf(Sample)!;
    expect(answer.$schema).toBe("http://json-schema.org/draft-07/schema#");
    const page = ((answer.properties as JsonSchema).pages as JsonSchema).items as JsonSchema;
    // A `.default()` field is optional in what the model writes.
    expect(page.required).toEqual(["title", "slug", "type"]);
  });
});

describe("toWireSchema: portable (Claude Code: draft-07 Ajv, then a draft 2020-12 tool schema)", () => {
  it("drops what either reader refuses or reads its own way, and keeps the rest", () => {
    const { schema, decode } = wire(Sample, "portable");
    expect(decode).toBeUndefined();
    const keys = new Set(objectNodes(schema).flatMap((node) => Object.keys(node)));
    for (const dropped of ["$schema", "format", "pattern", "prefixItems", "additionalItems"]) {
      expect(keys).not.toContain(dropped);
    }
    const page = ((schema.properties as JsonSchema).pages as JsonSchema).items as JsonSchema;
    expect((page.properties as JsonSchema).title).toEqual({ type: "string", minLength: 1, maxLength: 120 });
    expect((page.properties as JsonSchema).slug).toEqual({ type: "string" });
    expect((schema.properties as JsonSchema).pages).toMatchObject({ maxItems: 24 });
  });

  it("writes a tuple as one item schema and a length, the form both drafts share", () => {
    const pair = wire(z.object({ lines: z.tuple([z.number(), z.number()]) }), "portable");
    expect((pair.schema.properties as JsonSchema).lines).toEqual({
      type: "array",
      items: { type: "number" },
      minItems: 2,
      maxItems: 2,
    });
    const mixed = wire(z.object({ row: z.tuple([z.string(), z.number()], z.boolean()) }), "portable");
    expect((mixed.schema.properties as JsonSchema).row).toEqual({
      type: "array",
      items: { anyOf: [{ type: "string" }, { type: "number" }, { type: "boolean" }] },
      minItems: 2,
    });
  });

  it("keeps no draft-07 tuple anywhere in a real JSON pass's schema", () => {
    const { schema } = wire(ProposalSetSchema, "portable");
    for (const node of objectNodes(schema)) {
      if ("items" in node) expect(Array.isArray(node.items)).toBe(false);
    }
  });
});

describe("toWireSchema: openai-strict (Codex)", () => {
  it("closes every object, requires every property, and keeps only the strict subset", () => {
    expectStrictSubset(wire(Sample, "openai-strict").schema);
  });

  it("makes an optional property nullable, and an optional nullable one is not wrapped twice", () => {
    const { schema } = wire(Sample, "openai-strict");
    const page = ((schema.properties as JsonSchema).pages as JsonSchema).items as JsonSchema;
    const properties = page.properties as JsonSchema;
    expect(properties.url).toEqual({ anyOf: [{ type: "string" }, { type: "null" }] });
    expect(properties.component_index).toEqual({ anyOf: [{ type: "integer" }, { type: "null" }] });
    expect(properties.parent).toEqual({ anyOf: [{ type: "string" }, { type: "null" }] });
    expect(properties.title).toEqual({ type: "string" });
  });

  it("loosens a tuple to its positions' union and a discriminant to a one-value enum", () => {
    const { schema } = wire(Sample, "openai-strict");
    const page = ((schema.properties as JsonSchema).pages as JsonSchema).items as JsonSchema;
    const references = (page.properties as JsonSchema).references as JsonSchema;
    const branches = ((references.anyOf as JsonSchema[])[0].items as JsonSchema).anyOf as JsonSchema[];
    expect(branches.map((b) => (b.properties as JsonSchema).kind)).toEqual([
      { type: "string", enum: ["symbol"] },
      { type: "string", enum: ["lines"] },
      { type: "string", enum: ["file"] },
    ]);
    expect((branches[1].properties as JsonSchema).lines).toEqual({ type: "array", items: { type: "integer" } });
  });

  it("decodes a strict answer back into one the Zod schema accepts", () => {
    const { decode } = wire(Sample, "openai-strict");
    const strictAnswer = {
      pages: [
        {
          title: "Login",
          slug: "login",
          url: null,
          type: "flow",
          component_index: null,
          parent: null,
          references: [
            { kind: "file", path: "src/a.ts", note: null },
            { kind: "lines", path: "src/b.ts", lines: [1, 9] },
            { kind: "symbol", path: "src/c.ts", symbol: "run" },
          ],
        },
      ],
    };
    const decoded = decode!(strictAnswer);
    expect(decoded).toEqual({
      pages: [
        {
          title: "Login",
          slug: "login",
          type: "flow",
          // An optional *nullable* field keeps its null: it is a legal value.
          parent: null,
          references: [
            { kind: "file", path: "src/a.ts" },
            { kind: "lines", path: "src/b.ts", lines: [1, 9] },
            { kind: "symbol", path: "src/c.ts", symbol: "run" },
          ],
        },
      ],
    });
    expect(Sample.safeParse(decoded).success).toBe(true);
    // Without the decode, the nulls are exactly what Zod rejects.
    expect(Sample.safeParse(strictAnswer).success).toBe(false);
  });

  it.each([
    ["a record", z.object({ byPath: z.record(z.string(), z.number()) })],
    ["a free-form value", z.object({ extra: z.unknown() })],
    ["an intersection", z.object({ both: z.intersection(z.object({ a: z.string() }), z.object({ b: z.string() })) })],
    ["a union at the root", z.union([z.object({ a: z.string() }), z.object({ b: z.string() })])],
  ])("refuses %s rather than send a schema OpenAI would reject", (_label, schema) => {
    expect(toWireSchema(answerSchemaOf(schema)!, "openai-strict")).toMatchObject({ ok: false });
  });

  it("refuses nesting past the strict subset's depth", () => {
    let deep: z.ZodType = z.string();
    for (let i = 0; i < 11; i++) deep = z.object({ next: deep });
    expect(toWireSchema(answerSchemaOf(deep)!, "openai-strict")).toMatchObject({
      ok: false,
      reason: expect.stringContaining("nesting"),
    });
  });
});

describe("CodeWiki's JSON passes", () => {
  it.each([
    ["outline", ProposalSetSchema],
    ["scout", ScoutOutputSchema],
    ["area naming", AreaNamesSchema],
    ["categories", CategoryPlanRawSchema],
    ["consolidation judge", JudgePlanRawSchema],
  ])("the %s answer has a form in both dialects", (_pass, schema) => {
    const answer = answerSchemaOf(schema as z.ZodType)!;
    expect(toWireSchema(answer, "portable")).toMatchObject({ ok: true });
    const strict = toWireSchema(answer, "openai-strict");
    if (!strict.ok) throw new Error(strict.reason);
    expectStrictSubset(strict.schema);
  });
});

describe("decodeStructuredStdout", () => {
  it("re-serializes a decoded JSON document", () => {
    expect(decodeStructuredStdout(' {"a":1,"b":null}\n', (v) => ({ ...(v as object), b: undefined }))).toBe('{"a":1}');
  });

  it("leaves stdout that is not one JSON document untouched", () => {
    const stdout = "Here you go:\n```json\n{}\n```";
    expect(decodeStructuredStdout(stdout, () => "never")).toBe(stdout);
  });
});

describe("structuredOutputEnabled", () => {
  it("is on by default and off by any off spelling", () => {
    expect(structuredOutputEnabled({})).toBe(true);
    expect(structuredOutputEnabled({ CODEWIKI_STRUCTURED_OUTPUT: "off" })).toBe(false);
    expect(structuredOutputEnabled({ CODEWIKI_STRUCTURED_OUTPUT: " No " })).toBe(false);
  });
});
