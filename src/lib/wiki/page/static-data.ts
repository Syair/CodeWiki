/**
 * Reading a JSX attribute expression as data without running it.
 *
 * A Page compiles with attribute expressions enabled (`compile-core.tsx`), so
 * `prop={anything()}` runs when the Page renders. A component whose prop must
 * be data has the expression's syntax tree read here first: the reader walks
 * it and builds the value itself, and accepts only the node kinds listed
 * below. Every other kind is refused by default, so syntax this file has
 * never heard of is refused too.
 */

export type StaticData =
  | string
  | number
  | boolean
  | null
  | StaticData[]
  | { [key: string]: StaticData };

type StaticDataRead = { ok: true; value: StaticData } | { ok: false; error: string };

type SyntaxNode = { readonly type: string; readonly [field: string]: unknown };

class NotStaticData extends Error {}

const RULE =
  "Only strings, numbers, booleans, null, arrays and plain objects are read, and nothing is evaluated.";

const REFUSED_KINDS: Readonly<Record<string, string>> = {
  Identifier: "an identifier",
  CallExpression: "a function call",
  NewExpression: "a constructor call",
  MemberExpression: "a property access",
  SpreadElement: "a spread",
  ArrowFunctionExpression: "a function",
  FunctionExpression: "a function",
  TemplateLiteral: "a template literal with an expression",
  TaggedTemplateExpression: "a tagged template",
};

function isNode(value: unknown): value is SyntaxNode {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { type?: unknown }).type === "string"
  );
}

function refuse(at: string, what: string): never {
  throw new NotStaticData(`${at} holds ${what}, which is not static data. ${RULE}`);
}

function readKey(property: SyntaxNode, at: string): string {
  const key = property.key;
  if (property.computed || !isNode(key)) refuse(at, "a computed key");
  if (key.type === "Identifier" && typeof key.name === "string") return key.name;
  if (key.type === "Literal" && typeof key.value === "string") return key.value;
  return refuse(at, "a key that is not a name or a string");
}

function read(node: unknown, at: string): StaticData {
  if (!isNode(node)) return refuse(at, "an empty slot");
  switch (node.type) {
    case "Literal": {
      const { value } = node;
      // A regex or bigint literal is a Literal node too, and neither is data.
      if ("regex" in node || "bigint" in node) return refuse(at, "a regex or bigint literal");
      if (value === null || typeof value === "string" || typeof value === "boolean") return value;
      if (typeof value === "number" && Number.isFinite(value)) return value;
      return refuse(at, "a number that is not finite");
    }
    case "TemplateLiteral": {
      const quasis = node.quasis as { value?: { cooked?: unknown } }[] | undefined;
      const cooked = quasis?.length === 1 ? quasis[0].value?.cooked : undefined;
      if ((node.expressions as unknown[] | undefined)?.length !== 0 || typeof cooked !== "string") {
        return refuse(at, REFUSED_KINDS.TemplateLiteral);
      }
      return cooked;
    }
    case "ArrayExpression":
      return (node.elements as unknown[]).map((element, index) => read(element, `${at}[${index}]`));
    case "ObjectExpression": {
      // A null prototype, so that a key such as `constructor` is only a key.
      const out: { [key: string]: StaticData } = Object.create(null);
      for (const property of node.properties as unknown[]) {
        if (!isNode(property) || property.type !== "Property") {
          return refuse(at, isNode(property) ? (REFUSED_KINDS[property.type] ?? property.type) : "an empty slot");
        }
        const key = readKey(property, at);
        const member = `${at}.${key}`;
        if (property.kind !== "init" || property.method) refuse(member, "a method or accessor");
        if (property.shorthand) refuse(member, REFUSED_KINDS.Identifier);
        // In an object literal `__proto__: x` sets the prototype; it is not a key.
        if (key === "__proto__") refuse(member, "a prototype");
        if (key in out) refuse(member, "a key written twice");
        out[key] = read(property.value, member);
      }
      return out;
    }
    default:
      return refuse(at, REFUSED_KINDS[node.type] ?? `syntax of kind ${node.type}`);
  }
}

/**
 * Read the syntax tree MDX attaches to an attribute expression (an estree
 * `Program` holding one expression) as data. `name` labels the value in the
 * error, which names the path to the first thing that is not data.
 */
export function readStaticData(program: unknown, name: string): StaticDataRead {
  const body = isNode(program) ? (program.body as unknown[] | undefined) : undefined;
  const statement = body?.length === 1 ? body[0] : undefined;
  if (!isNode(statement) || statement.type !== "ExpressionStatement") {
    return { ok: false, error: `${name} is not one expression. ${RULE}` };
  }
  try {
    return { ok: true, value: read(statement.expression, name) };
  } catch (error) {
    if (error instanceof NotStaticData) return { ok: false, error: error.message };
    throw error;
  }
}
