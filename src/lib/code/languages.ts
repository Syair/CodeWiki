/**
 * The per-language grammar knowledge behind symbol resolution:
 * which node types declare a citable symbol, which scopes make a declaration a
 * local implementation detail rather than a Reference anchor, which bytes belong
 * to a cited symbol, and what its signature is.
 *
 * Pure tree walking — no WASM runtime, no I/O. `web-tree-sitter` enters only as
 * the `Node` *type*, so this module adds no load-time dependency of its own;
 * the runtime that produces those nodes lives in `treesitter.ts`, and the
 * indexing that consumes these decisions in `symbol-index.ts`.
 */

import type { Node } from "web-tree-sitter";

/**
 * Declaration node types whose `name` field identifies a citable symbol.
 * TS is a superset grammar of JS, so one set covers ts/tsx/js/jsx; the
 * python-only types simply never match in those trees (and vice versa).
 */
const DECLARATION_TYPES = new Set([
  // TypeScript / JavaScript
  "function_declaration",
  "generator_function_declaration",
  "class_declaration",
  "abstract_class_declaration",
  "interface_declaration",
  "type_alias_declaration",
  "enum_declaration",
  "method_definition",
  "public_field_definition",
  "field_definition",
  "property_definition",
  // Python
  "function_definition",
  "class_definition",
  // Go (method_declaration also appears in Java trees — name-field match
  // works identically there). The *_spec types carry the name inside a
  // declaration statement; hashTarget lifts to the enclosing declaration.
  "method_declaration",
  "type_spec",
  "type_alias",
  "const_spec",
  "var_spec",
  // Rust
  "function_item",
  "struct_item",
  "enum_item",
  "trait_item",
  "type_item",
  "const_item",
  "static_item",
  "mod_item",
  "union_item",
  "macro_definition",
  // Java (class/interface/enum_declaration shared with the TS set above)
  "record_declaration",
  "constructor_declaration",
  "annotation_type_declaration",
  "enum_constant",
]);

/**
 * Scope nodes whose bodies are executable. Variable/assignment declarations
 * below one of these nodes are local implementation details, not stable
 * Reference anchors. Named declarations (functions/classes/methods) still
 * pass through, so a genuinely nested named declaration remains citable.
 */
export const FUNCTION_SCOPE_TYPES = new Set([
  // TypeScript / JavaScript
  "function_declaration",
  "generator_function_declaration",
  "function_expression",
  "generator_function",
  "arrow_function",
  "method_definition",
  // Python
  "function_definition",
  // Go / Rust / Java
  "func_literal",
  "function_item",
  "method_declaration",
  "constructor_declaration",
  "lambda_expression",
]);

/** Node types we never descend into — declarations can't live inside them. */
export const SKIP_SUBTREES = new Set([
  // TS / JS / Python
  "string",
  "template_string",
  "comment",
  // Go
  "interpreted_string_literal",
  "raw_string_literal",
  // Rust / Java
  "string_literal",
  "line_comment",
  "block_comment",
  "text_block",
]);

function isInsideFunctionScope(node: Node): boolean {
  let current = node.parent;
  while (current) {
    if (FUNCTION_SCOPE_TYPES.has(current.type)) return true;
    current = current.parent;
  }
  return false;
}

/**
 * The child node holding the name this node declares, or null when it
 * declares none. A node rather than its text, so a caller can tell the
 * declared name from a same-spelled child elsewhere in the declaration (the
 * value in `handler = handler`).
 */
export function declarationNameNode(node: Node): Node | null {
  // Node.type is a WASM call, including for non-declarations.
  const type = node.type;
  if (DECLARATION_TYPES.has(type)) {
    const named =
      node.childForFieldName("name") ?? node.childForFieldName("property");
    if (named) return named;
    // JavaScript class fields use a `property_identifier` as their first
    // named child rather than exposing a `name` field.
    if (type === "field_definition" || type === "property_definition") {
      return node.namedChild(0);
    }
    return null;
  }
  // `const foo = ...` — the declarator carries the name; hashTarget chooses
  // the whole statement for a standalone declaration and this declarator for
  // a multi-declarator group so the initializer is covered without siblings.
  if (type === "variable_declarator") {
    if (isInsideFunctionScope(node)) return null;
    return node.childForFieldName("name");
  }
  // Python module-level `FOO = ...`
  if (type === "assignment" || type === "assignment_expression") {
    if (isInsideFunctionScope(node)) return null;
    const left = node.childForFieldName("left");
    if (left?.type === "identifier") return left;
  }
  return null;
}

/** The bare symbol name this node declares, or null when it declares none. */
export function declarationName(node: Node): string | null {
  return declarationNameNode(node)?.text ?? null;
}

/**
 * Hash-target helpers keep standalone declarations whole (for example,
 * `export const x = …`) while allowing grouped declarations to narrow to the
 * individual spec/declarator.
 */
const GO_SPEC_TYPES = new Set(["type_spec", "type_alias", "const_spec", "var_spec"]);
const GO_DECLARATION_TYPES = new Set([
  "type_declaration",
  "const_declaration",
  "var_declaration",
]);

function namedChildrenOfType(node: Node, type: string): Node[] {
  const children: Node[] = [];
  for (let i = 0; i < node.namedChildCount; i++) {
    const child = node.namedChild(i);
    if (child?.type === type) children.push(child);
  }
  return children;
}

function enclosingGoDeclaration(node: Node): Node | null {
  let current = node.parent;
  while (current && !GO_DECLARATION_TYPES.has(current.type)) {
    current = current.parent;
  }
  return current;
}

/** A Go declaration with parentheses is a group even when it has one spec. */
function isGroupedGoDeclaration(node: Node): boolean {
  for (let i = 0; i < node.childCount; i++) {
    const child = node.child(i);
    if (child?.type === "(") return true;
    // The Go grammar wraps a grouped var declaration in a var_spec_list,
    // whose parentheses are one level below var_declaration.
    if (child?.type === "var_spec_list") {
      for (let j = 0; j < child.childCount; j++) {
        if (child.child(j)?.type === "(") return true;
      }
    }
  }
  return false;
}

/**
 * Return the smallest source node whose bytes belong to the cited symbol.
 *
 * A standalone variable/spec still hashes its declaration statement (and an
 * export wrapper when one exists), preserving the original Reference contract.
 * In a grouped declaration, however, hashing that parent would make a sibling
 * edit stale every symbol in the group. The individual declarator/spec is the
 * target instead, and its source range follows the same boundary.
 */
export function hashTarget(node: Node): Node {
  let target = node;
  if (node.type === "variable_declarator" && node.parent) {
    const declaration = node.parent; // lexical_declaration | variable_declaration
    const declarators = namedChildrenOfType(declaration, "variable_declarator");
    target = declarators.length > 1 ? node : declaration;
  }
  // Go: a spec carries the name. Standalone declarations retain the complete
  // `const`/`var`/`type` statement; grouped declarations isolate this spec.
  if (GO_SPEC_TYPES.has(node.type)) {
    const declaration = enclosingGoDeclaration(node);
    if (declaration) {
      target = isGroupedGoDeclaration(declaration) ? node : declaration;
    }
  }
  if (
    (node.type === "assignment" || node.type === "assignment_expression") &&
    node.parent?.type === "expression_statement"
  ) {
    target = node.parent;
  }
  if (target.parent?.type === "export_statement") {
    target = target.parent;
  }
  return target;
}

/**
 * Value node types that make a `name = …` declaration function-shaped, so its
 * head is a real signature rather than the first physical line.
 */
const FUNCTION_VALUE_TYPES = new Set([
  "arrow_function",
  "function_expression",
  "generator_function",
]);

/** The declaration's head — what the per-symbol `signature_hash` tracks. */
export function signatureOf(node: Node): string {
  const body = node.childForFieldName("body");
  if (body && body.startIndex > node.startIndex) {
    return node.text.slice(0, body.startIndex - node.startIndex).trim();
  }
  // `export const f = (…) => …` — the dominant declaration form here — parses
  // to a `variable_declarator`, which has no `body` field. The first-line rule
  // below would then return the *whole* declaration for a one-line arrow (body
  // included, so `signature_hash` tracks the body and the
  // signature-vs-body distinction never fires) and a truncated `f = (` stub for
  // a multi-line one. Slice to the function value's own body instead, so the
  // head is name + parameters + return type.
  const value = node.childForFieldName("value");
  const valueBody =
    value && FUNCTION_VALUE_TYPES.has(value.type)
      ? value.childForFieldName("body")
      : null;
  if (valueBody && valueBody.startIndex > node.startIndex) {
    return node.text
      .slice(0, valueBody.startIndex - node.startIndex)
      .trim()
      .replace(/=>$/, "")
      .trim();
  }
  const firstLine = node.text.indexOf("\n");
  return firstLine === -1 ? node.text : node.text.slice(0, firstLine);
}
