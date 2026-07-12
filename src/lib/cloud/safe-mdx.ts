import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import remarkMdx from "remark-mdx";
import { splitPage } from "@/lib/drift/frontmatter";
import { ALLOWED_COMPONENT_NAMES } from "@/lib/wiki/component-vocabulary";

export type SafeValue = string | number | boolean | null | SafeValue[] | { [key: string]: SafeValue };
export type SafeNode = {
  type: string;
  value?: string;
  depth?: number;
  ordered?: boolean;
  start?: number | null;
  url?: string;
  title?: string | null;
  lang?: string | null;
  align?: Array<"left" | "right" | "center" | null>;
  name?: string;
  props?: Record<string, SafeValue>;
  children?: SafeNode[];
};

type RawNode = {
  type: string;
  value?: string;
  depth?: number;
  ordered?: boolean;
  start?: number | null;
  url?: string;
  title?: string | null;
  lang?: string | null;
  align?: Array<"left" | "right" | "center" | null>;
  name?: string | null;
  attributes?: RawAttribute[];
  children?: RawNode[];
};
type RawAttribute = {
  type: string;
  name?: string;
  value?: string | { type: string; value?: string } | null;
};

const MAX_SOURCE_BYTES = 1024 * 1024;
const MAX_NODES = 20_000;
const MAX_DEPTH = 64;
const ALLOWED = new Set<string>(ALLOWED_COMPONENT_NAMES);
const SAFE_INTRINSICS = new Set(["code", "strong", "em", "kbd", "span", "sup", "sub"]);

const PROPS: Record<string, Record<string, "string" | "number" | "boolean" | "numbers" | "any">> = {
  Citation: { path: "string", symbol: "string", lines: "numbers" },
  CodeEmbed: { path: "string", symbol: "string", language: "string", code: "string", highlight: "numbers" },
  CrossLink: { id: "string", page: "string" },
  Mermaid: { chart: "string" },
  Note: { type: "string", title: "string" },
  Screenshot: { src: "string", alt: "string", caption: "string" },
  ScreenshotAnnotation: { x: "number", y: "number", w: "number", h: "number", marker: "string", label: "string" },
  Step: { number: "number", title: "string" },
  StepList: {},
  Tab: { id: "string", label: "string" },
  Tabs: {},
};

function safeUrl(value: string): string {
  const trimmed = value.trim();
  if (/^(https?:|mailto:)/i.test(trimmed)) return trimmed;
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) {
    throw new Error(`Unsafe link URL: ${value}`);
  }
  if (/^(?:[./#]|[A-Za-z0-9_-])/.test(trimmed) && !trimmed.includes("\\")) {
    return trimmed;
  }
  throw new Error(`Unsafe link URL: ${value}`);
}

function literalExpression(value: string): SafeValue {
  const trimmed = value.trim();
  if (
    trimmed.startsWith("`") &&
    trimmed.endsWith("`") &&
    !/(^|[^\\])\$\{/.test(trimmed)
  ) {
    return trimmed
      .slice(1, -1)
      .replace(/\\`/g, "`")
      .replace(/\\\$\{/g, "${")
      .replace(/\\\\/g, "\\");
  }
  try {
    return JSON.parse(trimmed) as SafeValue;
  } catch {
    throw new Error("Only JSON literals and interpolation-free template strings are allowed in component props");
  }
}

function validateProp(component: string, prop: string, value: SafeValue): void {
  const expected = PROPS[component]?.[prop];
  if (!expected) throw new Error(`Unsupported prop ${prop} on <${component}>`);
  if (expected === "string" && typeof value !== "string") {
    throw new Error(`${component}.${prop} must be a string`);
  }
  if (expected === "number" && typeof value !== "number") {
    throw new Error(`${component}.${prop} must be a number`);
  }
  if (expected === "boolean" && typeof value !== "boolean") {
    throw new Error(`${component}.${prop} must be a boolean`);
  }
  if (expected === "numbers" && (!Array.isArray(value) || value.some((item) => typeof item !== "number"))) {
    throw new Error(`${component}.${prop} must be an array of numbers`);
  }
}

function componentProps(node: RawNode): Record<string, SafeValue> {
  const component = node.name;
  if (!component || !ALLOWED.has(component)) {
    throw new Error(`Unsupported hosted component: ${component ?? "fragment"}`);
  }
  const props: Record<string, SafeValue> = {};
  for (const attribute of node.attributes ?? []) {
    if (attribute.type !== "mdxJsxAttribute" || !attribute.name || attribute.name === "children") {
      throw new Error(`Spread, computed, and children props are not allowed on <${component}>`);
    }
    let value: SafeValue;
    if (attribute.value === null || attribute.value === undefined) value = true;
    else if (typeof attribute.value === "string") value = attribute.value;
    else if (attribute.value.type === "mdxJsxAttributeValueExpression") {
      value = literalExpression(attribute.value.value ?? "");
    } else throw new Error(`Unsupported attribute value on <${component}>`);
    validateProp(component, attribute.name, value);
    props[attribute.name] = value;
  }
  return props;
}

const CONTAINERS = new Set([
  "root", "paragraph", "blockquote", "list", "listItem", "strong", "emphasis",
  "delete", "table", "tableRow", "tableCell",
]);

function convert(node: RawNode, state: { count: number }, depth: number): SafeNode {
  state.count += 1;
  if (state.count > MAX_NODES) throw new Error("Hosted Page exceeds the node limit");
  if (depth > MAX_DEPTH) throw new Error("Hosted Page exceeds the nesting limit");
  const children = () => (node.children ?? []).map((child) => convert(child, state, depth + 1));

  if (CONTAINERS.has(node.type)) {
    return {
      type: node.type,
      ...(node.type === "list" ? { ordered: node.ordered, start: node.start } : {}),
      ...(node.type === "table" ? { align: node.align } : {}),
      children: children(),
    };
  }
  if (node.type === "heading") return { type: "heading", depth: node.depth, children: children() };
  if (node.type === "text" || node.type === "inlineCode") return { type: node.type, value: node.value ?? "" };
  if (node.type === "code") return { type: "code", value: node.value ?? "", lang: node.lang ?? null };
  if (node.type === "break" || node.type === "thematicBreak") return { type: node.type };
  if (node.type === "link") return { type: "link", url: safeUrl(node.url ?? ""), title: node.title, children: children() };
  if (node.type === "image") {
    return { type: "image", url: safeUrl(node.url ?? ""), value: (node as RawNode & { alt?: string }).alt ?? "" };
  }
  if (node.type === "mdxJsxFlowElement" || node.type === "mdxJsxTextElement") {
    if (node.name && SAFE_INTRINSICS.has(node.name)) {
      if ((node.attributes ?? []).length > 0) {
        throw new Error(`Hosted intrinsic <${node.name}> does not accept attributes`);
      }
      return { type: "intrinsic", name: node.name, children: children() };
    }
    return {
      type: "component",
      name: node.name ?? undefined,
      props: componentProps(node),
      children: children(),
    };
  }
  if (node.type === "mdxFlowExpression" || node.type === "mdxTextExpression") {
    const value = (node.value ?? "").trim();
    if (
      !value.startsWith("`") ||
      !value.endsWith("`") ||
      /(^|[^\\])\$\{/.test(value)
    ) {
      throw new Error(`Unsupported or executable MDX node: ${node.type}`);
    }
    return { type: "text", value: literalExpression(value) as string };
  }
  throw new Error(`Unsupported or executable MDX node: ${node.type}`);
}

export function parseSafeHostedMdx(source: string): SafeNode {
  if (new TextEncoder().encode(source).byteLength > MAX_SOURCE_BYTES) {
    throw new Error("Hosted Page exceeds the 1 MiB render limit");
  }
  const page = splitPage(source);
  if (!page) throw new Error("Invalid Page frontmatter");
  const tree = unified().use(remarkParse).use(remarkGfm).use(remarkMdx).parse(page.body);
  return convert(tree as RawNode, { count: 0 }, 0);
}
