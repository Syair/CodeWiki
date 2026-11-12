/**
 * Native structured output for CLI Agents (ADR-0070).
 *
 * A JSON pass (`agent-json.ts`) states its answer's shape twice: in the prompt,
 * as the fenced-JSON contract every Agent reads (`output-contract.ts`), and as
 * the Zod schema that validates what comes back. Both CLIs CodeWiki drives can
 * now hold the model to a JSON Schema themselves (`claude -p --json-schema`,
 * `codex exec --output-schema`), so the second statement reaches the CLI too,
 * and the answer arrives as the schema's JSON rather than prose to dig a fence
 * out of.
 *
 * The two CLIs check different dialects, and each refuses what it does not
 * know instead of ignoring it. That is why this module exists:
 *
 *   - `portable`: Claude Code reads the schema twice. It compiles it locally
 *     with Ajv in strict mode, which refuses draft 2020-12 (`$schema`,
 *     `prefixItems`, Zod's default target) and any keyword outside draft-07;
 *     then it sends it to the API as a tool's input schema, which must be
 *     valid draft 2020-12 and so refuses draft-07's tuple form. Only the
 *     subset both drafts read alike passes both (verified on 2.1.319).
 *   - `openai-strict`: Codex sends the schema verbatim as a strict Responses
 *     `json_schema` format (verified on 0.167.0), which takes only OpenAI's
 *     strict subset: every object closed, every property required, no
 *     free-form values.
 *
 * **The wire schema may be looser than the Zod schema, never stricter.** Fine
 * constraints (lengths, bounds, item counts, patterns, formats) are dropped
 * wherever a dialect cannot be trusted with them, and Zod still checks every
 * one of them when the answer comes back. A dropped keyword can cost a
 * validation retry; it can never reject a valid answer. A schema a dialect
 * cannot express loosely enough is not sent at all, and the pass runs on the
 * prompt contract alone, as it did before ADR-0070.
 */

import { z, type ZodType } from "zod";
import { readEnvFlag } from "@/lib/util/fail-closed-env";

export type JsonSchema = Record<string, unknown>;

/** The schema dialects a CLI's validator accepts; see the module comment. */
export type StructuredOutputDialect = "portable" | "openai-strict";

/**
 * A schema in one dialect, with the step that maps the CLI's answer back onto
 * the Zod schema's input when the dialect changed the answer's shape. Only
 * `openai-strict` does (an optional property arrives as `null`), so only it
 * carries a `decode`.
 */
export type WireSchema =
  | { ok: true; schema: JsonSchema; decode?: (value: unknown) => unknown }
  | { ok: false; reason: string };

/**
 * Native structured output is on unless `CODEWIKI_STRUCTURED_OUTPUT=off` (or
 * any off spelling, `readEnvFlag`), which reproduces the pre-ADR-0070
 * invocations exactly: the escape hatch if a CLI release changes its flag's
 * behavior before its catalog entry catches up.
 */
export function structuredOutputEnabled(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  return readEnvFlag("CODEWIKI_STRUCTURED_OUTPUT", env.CODEWIKI_STRUCTURED_OUTPUT, true);
}

/**
 * The answer schema a JSON pass hands the Agent port: the Zod schema's *input*
 * side (what the model must write, so a `.default()` field is optional) as
 * draft-07 JSON Schema, the neutral form each dialect is derived from. A
 * schema Zod cannot express yields null, and the pass runs on its prompt
 * contract alone.
 */
export function answerSchemaOf(schema: ZodType): JsonSchema | null {
  try {
    const json: unknown = z.toJSONSchema(schema, {
      target: "draft-07",
      io: "input",
      unrepresentable: "any",
    });
    return isRecord(json) ? json : null;
  } catch {
    return null;
  }
}

/** The answer schema in `dialect`, or why it cannot be expressed there. */
export function toWireSchema(schema: JsonSchema, dialect: StructuredOutputDialect): WireSchema {
  if (dialect === "portable") {
    return { ok: true, schema: toPortable(schema) as JsonSchema };
  }
  try {
    const budget: StrictBudget = { properties: 0, enumValues: 0 };
    const converted = toStrict(schema, 1, budget);
    if (converted.schema.type !== "object") {
      return { ok: false, reason: "the answer's root is not an object" };
    }
    return { ok: true, schema: converted.schema, decode: converted.decode };
  } catch (error) {
    if (error instanceof Unsupported) return { ok: false, reason: error.message };
    throw error;
  }
}

/**
 * Map a CLI's raw stdout through a dialect's decode. Stdout that is not one
 * JSON document is returned untouched, so the prompt contract's extractor
 * still sees exactly what the Agent wrote and the validation retry explains
 * the failure the usual way.
 */
export function decodeStructuredStdout(stdout: string, decode: (value: unknown) => unknown): string {
  let value: unknown;
  try {
    value = JSON.parse(stdout.trim());
  } catch {
    return stdout;
  }
  return JSON.stringify(decode(value));
}

/* ------------------------------------------------------------------------ */
/* portable, for Claude Code: draft-07 locally, draft 2020-12 at the API     */
/* ------------------------------------------------------------------------ */

/**
 * Keywords kept, the ones draft-07 and draft 2020-12 read the same way.
 * Everything else is dropped: `$schema` (whichever dialect it named, one of
 * the two readers would refuse it), tuple keywords (handled below),
 * annotations either may not know, and `format` / `pattern`, whose meaning
 * depends on the validator (an unknown format is an Ajv strict-mode error; a
 * JavaScript regex may not compile under Ajv's unicode flag). Zod re-checks
 * all of them.
 */
const PORTABLE_KEYWORDS = new Set([
  "type",
  "enum",
  "const",
  "description",
  "title",
  "default",
  "properties",
  "required",
  "additionalProperties",
  "minProperties",
  "maxProperties",
  "propertyNames",
  "items",
  "minItems",
  "maxItems",
  "uniqueItems",
  "contains",
  "minLength",
  "maxLength",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "multipleOf",
  "anyOf",
  "oneOf",
  "allOf",
  "not",
  "$ref",
  "definitions",
]);

/** Keywords whose value is one subschema. */
const SUBSCHEMA_KEYWORDS = new Set(["additionalProperties", "propertyNames", "contains", "not"]);
/** Keywords whose value is a list of subschemas. */
const SUBSCHEMA_LIST_KEYWORDS = new Set(["anyOf", "oneOf", "allOf"]);
/** Keywords whose value maps names to subschemas. */
const SUBSCHEMA_MAP_KEYWORDS = new Set(["properties", "definitions"]);

function toPortable(node: unknown): unknown {
  if (!isRecord(node)) return node;
  const out: JsonSchema = {};
  for (const [key, value] of Object.entries(node)) {
    if (!PORTABLE_KEYWORDS.has(key)) continue;
    if (SUBSCHEMA_MAP_KEYWORDS.has(key) && isRecord(value)) {
      out[key] = Object.fromEntries(Object.entries(value).map(([name, sub]) => [name, toPortable(sub)]));
    } else if (SUBSCHEMA_LIST_KEYWORDS.has(key) && Array.isArray(value)) {
      out[key] = value.map(toPortable);
    } else if (key === "items" && Array.isArray(value)) {
      Object.assign(out, portableTuple(node, value));
    } else if (key === "items" || SUBSCHEMA_KEYWORDS.has(key)) {
      out[key] = toPortable(value);
    } else {
      out[key] = value;
    }
  }
  return out;
}

/**
 * A tuple has no form both drafts share: draft-07 writes it as an `items`
 * list, which draft 2020-12 refuses, and 2020-12's `prefixItems` is unknown
 * to draft-07. So it is loosened to one item schema ("any of its positions",
 * plus its rest) and its length, which both read alike; Zod checks the order.
 * Zod sets `minItems` / `maxItems` itself for a tuple with optional elements;
 * without them a tuple with no rest has exactly its positions' length.
 */
function portableTuple(node: JsonSchema, items: readonly unknown[]): JsonSchema {
  const rest = isRecord(node.additionalItems) ? [node.additionalItems] : [];
  const positions = uniqueSchemas([...items, ...rest]).map(toPortable);
  const out: JsonSchema = { items: positions.length === 1 ? positions[0] : { anyOf: positions } };
  if (!("minItems" in node)) out.minItems = items.length;
  if (!("maxItems" in node) && rest.length === 0 && node.additionalItems !== true) out.maxItems = items.length;
  return out;
}

/* ------------------------------------------------------------------------ */
/* openai-strict, for Codex's strict Responses format                        */
/* ------------------------------------------------------------------------ */

class Unsupported extends Error {}

/** OpenAI's strict-mode limits on one schema (Structured Outputs guide). */
const STRICT_MAX_DEPTH = 10;
const STRICT_MAX_PROPERTIES = 5_000;
const STRICT_MAX_ENUM_VALUES = 1_000;

type StrictBudget = { properties: number; enumValues: number };
type Decode = (value: unknown) => unknown;
type Converted = { schema: JsonSchema; decode: Decode };

const identity: Decode = (value) => value;
const PRIMITIVE_TYPES = new Set(["string", "number", "integer", "boolean", "null"]);

/**
 * Keywords that would change what the strict subset means, or that it lacks.
 * A schema using one is not sent: dropping it could make the wire schema
 * stricter than Zod's (`allOf`, `not`) or leave a value OpenAI cannot express.
 */
const STRICT_REFUSED = ["$ref", "allOf", "not", "if", "patternProperties", "dependencies"];

function toStrict(node: unknown, depth: number, budget: StrictBudget): Converted {
  if (!isRecord(node)) throw new Unsupported("a subschema is not an object");
  if (depth > STRICT_MAX_DEPTH) throw new Unsupported(`nesting deeper than ${STRICT_MAX_DEPTH} levels`);
  for (const key of STRICT_REFUSED) {
    if (key in node) throw new Unsupported(`the strict subset has no "${key}"`);
  }
  const description = typeof node.description === "string" ? { description: node.description } : {};

  const union = node.anyOf ?? node.oneOf;
  if (union !== undefined) {
    if (!Array.isArray(union) || union.length === 0) throw new Unsupported("an empty union");
    return strictUnion(union, depth, budget, description);
  }

  const values = node.enum ?? ("const" in node ? [node.const] : undefined);
  const type = node.type ?? (values ? typeOfValues(values) : undefined);
  if (type === undefined) throw new Unsupported("a value with no type (free-form JSON)");

  if (Array.isArray(type)) {
    // `["string", "null"]` and the like: one union branch per type, each
    // keeping only the enum values of its own type.
    return strictUnion(
      type.map((t) => {
        const branch: JsonSchema = { ...node, type: t };
        delete branch.const;
        if (Array.isArray(values)) branch.enum = values.filter((v) => jsonTypeMatches(v, t));
        else delete branch.enum;
        return branch;
      }),
      depth,
      budget,
      description,
    );
  }
  if (typeof type !== "string") throw new Unsupported("a malformed type");

  if (type === "object") return strictObject(node, depth, budget, description);
  if (type === "array") return strictArray(node, depth, budget, description);
  if (!PRIMITIVE_TYPES.has(type)) throw new Unsupported(`an unknown type "${type}"`);

  const schema: JsonSchema = { type, ...description };
  if (values) {
    if (!Array.isArray(values)) throw new Unsupported("a malformed enum");
    budget.enumValues += values.length;
    if (budget.enumValues > STRICT_MAX_ENUM_VALUES) throw new Unsupported("too many enum values");
    schema.enum = values;
  }
  return { schema, decode: identity };
}

function strictObject(node: JsonSchema, depth: number, budget: StrictBudget, description: JsonSchema): Converted {
  const properties = node.properties ?? {};
  if (!isRecord(properties)) throw new Unsupported("malformed properties");
  const extra = node.additionalProperties;
  if (isRecord(extra) && Object.keys(extra).length > 0) {
    throw new Unsupported("an object with typed extra properties (a record)");
  }
  if (Object.keys(properties).length === 0) {
    throw new Unsupported("an object with no declared properties");
  }
  const required = new Set(Array.isArray(node.required) ? node.required : []);
  const wireProperties: JsonSchema = {};
  // Properties the wire schema had to make nullable because they are
  // optional: a `null` answer for one of them means "absent".
  const nulledOptional = new Set<string>();
  const decoders = new Map<string, Decode>();
  for (const [name, sub] of Object.entries(properties)) {
    budget.properties += 1;
    if (budget.properties > STRICT_MAX_PROPERTIES) throw new Unsupported("too many properties");
    const converted = toStrict(sub, depth + 1, budget);
    decoders.set(name, converted.decode);
    if (required.has(name) || acceptsNull(sub)) {
      wireProperties[name] = converted.schema;
    } else {
      wireProperties[name] = nullable(converted.schema);
      nulledOptional.add(name);
    }
  }
  return {
    schema: {
      type: "object",
      ...description,
      properties: wireProperties,
      required: Object.keys(wireProperties),
      additionalProperties: false,
    },
    decode: (value) => {
      if (!isRecord(value)) return value;
      const out: JsonSchema = {};
      for (const [name, field] of Object.entries(value)) {
        if (field === null && nulledOptional.has(name)) continue;
        const decode = decoders.get(name);
        out[name] = decode ? decode(field) : field;
      }
      return out;
    },
  };
}

function strictArray(node: JsonSchema, depth: number, budget: StrictBudget, description: JsonSchema): Converted {
  const items = node.items;
  if (items === undefined) throw new Unsupported("an array with no item schema");
  // A tuple (draft-07 `items` list) is loosened to "any of its positions",
  // its trailing `additionalItems` to one more branch, and identical
  // positions to one; Zod checks order and length.
  const positions = Array.isArray(items)
    ? uniqueSchemas([...items, ...(isRecord(node.additionalItems) ? [node.additionalItems] : [])])
    : null;
  const converted = positions
    ? positions.length === 1
      ? toStrict(positions[0], depth + 1, budget)
      : strictUnion(positions, depth + 1, budget, {})
    : toStrict(items, depth + 1, budget);
  return {
    schema: { type: "array", ...description, items: converted.schema },
    decode: (value) => (Array.isArray(value) ? value.map(converted.decode) : value),
  };
}

function strictUnion(
  branches: readonly unknown[],
  depth: number,
  budget: StrictBudget,
  description: JsonSchema,
): Converted {
  const converted: Converted[] = [];
  for (const branch of branches) {
    const one = toStrict(branch, depth, budget);
    // Flatten a nested union so every branch the decoder tests is concrete.
    // Each inner branch keeps the nested union's own decode, which picks the
    // same inner branch again.
    if (Array.isArray(one.schema.anyOf) && Object.keys(one.schema).every((k) => k === "anyOf" || k === "description")) {
      for (const schema of one.schema.anyOf as JsonSchema[]) converted.push({ schema, decode: one.decode });
    } else {
      converted.push(one);
    }
  }
  return {
    schema: { ...description, anyOf: converted.map((c) => c.schema) },
    decode: (value) => {
      const branch = converted.find((c) => matchesBranch(c.schema, value));
      return branch ? branch.decode(value) : value;
    },
  };
}

/**
 * Whether `value` belongs to `branch`, judged the way a decoder needs: by JSON
 * type, and for objects by every single-valued enum property (a discriminant
 * such as `kind: "symbol"`) the value carries.
 */
function matchesBranch(branch: JsonSchema, value: unknown): boolean {
  const type = branch.type;
  if (Array.isArray(branch.anyOf)) return branch.anyOf.some((b) => isRecord(b) && matchesBranch(b, value));
  if (value === null) return type === "null";
  if (Array.isArray(value)) return type === "array";
  if (typeof value === "boolean") return type === "boolean";
  if (typeof value === "number") return type === "number" || (type === "integer" && Number.isInteger(value));
  if (typeof value === "string") {
    return type === "string" && (!Array.isArray(branch.enum) || branch.enum.includes(value));
  }
  if (!isRecord(value) || type !== "object") return false;
  const properties = isRecord(branch.properties) ? branch.properties : {};
  return Object.entries(properties).every(([name, sub]) => {
    if (!(name in value) || !isRecord(sub) || !Array.isArray(sub.enum) || sub.enum.length !== 1) return true;
    return sub.enum[0] === value[name];
  });
}

function uniqueSchemas(schemas: readonly unknown[]): unknown[] {
  const seen = new Set<string>();
  return schemas.filter((schema) => {
    const key = JSON.stringify(schema);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function nullable(schema: JsonSchema): JsonSchema {
  if (Array.isArray(schema.anyOf)) return { ...schema, anyOf: [...schema.anyOf, { type: "null" }] };
  return { anyOf: [schema, { type: "null" }] };
}

/** Whether the original (pre-conversion) subschema admits `null`. */
function acceptsNull(node: unknown): boolean {
  if (!isRecord(node)) return false;
  if (node.type === "null") return true;
  if (Array.isArray(node.type) && node.type.includes("null")) return true;
  if (Array.isArray(node.enum) && node.enum.includes(null)) return true;
  if ("const" in node && node.const === null) return true;
  const union = node.anyOf ?? node.oneOf;
  return Array.isArray(union) && union.some(acceptsNull);
}

/** The one primitive type an untyped enum's values share, if they share one. */
function typeOfValues(values: unknown): string | undefined {
  if (!Array.isArray(values) || values.length === 0) return undefined;
  const types = new Set(values.map(primitiveTypeOf));
  if (types.size !== 1) return undefined;
  const [only] = types;
  return only;
}

function primitiveTypeOf(value: unknown): string | undefined {
  if (value === null) return "null";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  if (typeof value === "string" || typeof value === "boolean") return typeof value;
  return undefined;
}

function jsonTypeMatches(value: unknown, type: unknown): boolean {
  const own = primitiveTypeOf(value);
  return own === type || (own === "integer" && type === "number");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
