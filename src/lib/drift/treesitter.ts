/**
 * Tree-sitter symbol resolution (ADR-0001).
 *
 * A Reference cites a symbol by name in a specific file. This module resolves
 * that name against the *current* source: parse the file with the grammar for
 * its language and walk the tree for declaration-shaped nodes whose name
 * matches. v1 languages were TypeScript/JavaScript and Python, per ADR-0001;
 * Go, Rust, and Java were added on the same mechanism.
 *
 * Runs only under Node.js (Route Handlers / server components with
 * `runtime = "nodejs"`): the WASM runtime and grammar binaries are read from
 * node_modules on disk. `web-tree-sitter` is listed in
 * `serverExternalPackages` so the bundler leaves its dynamic fs access alone.
 */

import { Parser, Language, type Node } from "web-tree-sitter";
import { resolve } from "node:path";

export type LangId =
  | "typescript"
  | "tsx"
  | "javascript"
  | "python"
  | "go"
  | "rust"
  | "java";

const GRAMMAR_WASM: Record<LangId, string> = {
  typescript: "tree-sitter-typescript/tree-sitter-typescript.wasm",
  tsx: "tree-sitter-typescript/tree-sitter-tsx.wasm",
  javascript: "tree-sitter-javascript/tree-sitter-javascript.wasm",
  python: "tree-sitter-python/tree-sitter-python.wasm",
  go: "tree-sitter-go/tree-sitter-go.wasm",
  rust: "tree-sitter-rust/tree-sitter-rust.wasm",
  java: "tree-sitter-java/tree-sitter-java.wasm",
};

/** Map a file path to the grammar that parses it, or null if unsupported. */
export function langForPath(path: string): LangId | null {
  const dot = path.lastIndexOf(".");
  const ext = dot === -1 ? "" : path.slice(dot).toLowerCase();
  switch (ext) {
    case ".ts":
    case ".mts":
    case ".cts":
      return "typescript";
    case ".tsx":
      return "tsx";
    case ".js":
    case ".mjs":
    case ".cjs":
    case ".jsx":
      return "javascript";
    case ".py":
      return "python";
    case ".go":
      return "go";
    case ".rs":
      return "rust";
    case ".java":
      return "java";
    default:
      return null;
  }
}

/**
 * WASM binaries live in CodeWiki's own node_modules — resolved from the app's
 * process.cwd(), never from the target codebase being documented.
 */
function appNodeModules(rel: string): string {
  return resolve(process.cwd(), "node_modules", rel);
}

let runtimeInit: Promise<void> | null = null;
const langCache = new Map<LangId, Promise<Language>>();
let sharedParser: Parser | null = null;

async function loadLanguage(id: LangId): Promise<Language> {
  runtimeInit ??= Parser.init({
    locateFile: () =>
      appNodeModules("web-tree-sitter/web-tree-sitter.wasm"),
  });
  await runtimeInit;
  let lang = langCache.get(id);
  if (!lang) {
    lang = Language.load(appNodeModules(GRAMMAR_WASM[id]));
    langCache.set(id, lang);
  }
  return lang;
}

/**
 * Parse `source` with the grammar for `lang` and hand the root node to `fn`,
 * deleting the tree afterward. The shared parser is reused across calls — fine
 * for the sequential, per-file walks the code-graph extractor (ADR-0022) does.
 * Returns `fn`'s result, or null when the source fails to parse.
 */
export async function withTree<T>(
  source: string,
  lang: LangId,
  fn: (root: Node) => T,
): Promise<T | null> {
  const language = await loadLanguage(lang);
  sharedParser ??= new Parser();
  sharedParser.setLanguage(language);
  const tree = sharedParser.parse(source);
  if (!tree) return null;
  try {
    return fn(tree.rootNode);
  } finally {
    tree.delete();
  }
}

export type ResolvedSymbol = {
  /** 1-based inclusive line range of the declaration in the current source. */
  startLine: number;
  endLine: number;
  /** Full source text of the declaration node. */
  text: string;
  /**
   * Declaration head — the text before the body for function-like nodes,
   * otherwise the first line. What `signature_hash` is computed over.
   */
  signature: string;
};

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
  // Python
  "function_definition",
  "class_definition",
  // Go (method_declaration also appears in Java trees — name-field match
  // works identically there). The *_spec types carry the name inside a
  // declaration statement; hashTarget lifts to the enclosing declaration.
  "method_declaration",
  "type_spec",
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

/** Node types we never descend into — declarations can't live inside them. */
const SKIP_SUBTREES = new Set([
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

function declarationName(node: Node): string | null {
  if (DECLARATION_TYPES.has(node.type)) {
    return node.childForFieldName("name")?.text ?? null;
  }
  // `const foo = ...` — the declarator carries the name; hash the whole
  // statement (parent lexical_declaration / variable_declaration) so the
  // initializer is covered.
  if (node.type === "variable_declarator") {
    return node.childForFieldName("name")?.text ?? null;
  }
  // Python module-level `FOO = ...`
  if (node.type === "assignment") {
    const left = node.childForFieldName("left");
    if (left?.type === "identifier") return left.text;
  }
  return null;
}

/**
 * For hashing we want the *statement*, not the inner declarator — line ranges
 * and hashes should cover `export const x = …`, not just `x = …`.
 */
function hashTarget(node: Node): Node {
  let target = node;
  if (node.type === "variable_declarator" && node.parent) {
    target = node.parent; // lexical_declaration | variable_declaration | java field_declaration
  }
  // Go: the spec carries the name, the declaration is the statement.
  if (/^(type|const|var)_spec$/.test(node.type) && node.parent) {
    target = node.parent; // type_declaration | const_declaration | var_declaration
  }
  if (node.type === "assignment" && node.parent?.type === "expression_statement") {
    target = node.parent;
  }
  if (target.parent?.type === "export_statement") {
    target = target.parent;
  }
  return target;
}

function signatureOf(node: Node): string {
  const body = node.childForFieldName("body");
  if (body && body.startIndex > node.startIndex) {
    return node.text.slice(0, body.startIndex - node.startIndex).trim();
  }
  const firstLine = node.text.indexOf("\n");
  return firstLine === -1 ? node.text : node.text.slice(0, firstLine);
}

/**
 * Resolve a symbol name in `source`. Dotted names ("Class.method") match on
 * the final segment. Returns the first match in document order, or null when
 * the symbol no longer exists in this file — which is what Broken means.
 */
export async function resolveSymbol(
  source: string,
  lang: LangId,
  symbol: string,
): Promise<ResolvedSymbol | null> {
  const language = await loadLanguage(lang);
  sharedParser ??= new Parser();
  sharedParser.setLanguage(language);
  const tree = sharedParser.parse(source);
  if (!tree) return null;

  const wanted = symbol.includes(".")
    ? symbol.slice(symbol.lastIndexOf(".") + 1)
    : symbol;

  try {
    let found: Node | null = null;
    const visit = (node: Node) => {
      if (found || SKIP_SUBTREES.has(node.type)) return;
      if (declarationName(node) === wanted) {
        found = node;
        return;
      }
      for (let i = 0; i < node.namedChildCount; i++) {
        const child = node.namedChild(i);
        if (child) visit(child);
        if (found) return;
      }
    };
    visit(tree.rootNode);
    if (!found) return null;

    const target = hashTarget(found);
    return {
      startLine: target.startPosition.row + 1,
      endLine: target.endPosition.row + 1,
      text: target.text,
      signature: signatureOf(found),
    };
  } finally {
    tree.delete();
  }
}
