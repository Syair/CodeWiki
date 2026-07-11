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
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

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
 * Locate a WASM binary in CodeWiki's *own* node_modules — never the target
 * codebase's. Two homes, tried in order:
 *
 *   1. `process.cwd()/node_modules` — the dev server and the standalone web
 *      bundle, both of which run with cwd at CodeWiki's root/dist.
 *   2. next to this module — the `codewiki-mcp` bundle (`dist/mcp/server.mjs`
 *      with its vendored `dist/mcp/node_modules`), which an external agent
 *      spawns with cwd set to the *target repo*, where (1) points at a
 *      node_modules that has never heard of tree-sitter. Without this
 *      fallback, every symbol resolution in the live endpoint fails on a
 *      published install (drift capture silently no-ops; save_page's strict
 *      validation rejects valid citations).
 */
function appNodeModules(rel: string): string {
  const candidates = [resolve(process.cwd(), "node_modules", rel)];
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    candidates.push(
      resolve(here, "node_modules", rel), // dist/mcp/server.mjs → dist/mcp/node_modules
      resolve(here, "..", "..", "..", "node_modules", rel), // src/lib/drift → repo root (tsx dev)
    );
  } catch {
    // import.meta.url unavailable in this module format — cwd is the answer.
  }
  return candidates.find(existsSync) ?? candidates[0];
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
/**
 * The **SymbolResolver** seam (COD-45): resolve a symbol name to its current
 * declaration, or null if it's gone. `check.ts` takes one of these injected
 * (defaulting to {@link defaultSymbolResolver}) so the drift rule can be tested
 * against a fake; `capture.ts` and `repair.ts` use the canonical const directly.
 */
export type SymbolResolver = (
  source: string,
  lang: LangId,
  symbol: string,
) => Promise<ResolvedSymbol | null>;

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

/** The canonical SymbolResolver — the real tree-sitter adapter. */
export const defaultSymbolResolver: SymbolResolver = resolveSymbol;

/**
 * Parse `source` once and index every declaration by name — first occurrence in
 * document order winning, exactly the match {@link resolveSymbol} returns for a
 * single name. The drift sweep cites many symbols per file (COD-perf: ~3.4x
 * symbol citations per distinct file), and {@link resolveSymbol} re-parses the
 * whole file for each. Indexing a file once and answering every citation from
 * the returned map replaces one parse per citation with one parse per file.
 *
 * The walk mirrors {@link resolveSymbol}: same `SKIP_SUBTREES`, same
 * `declarationName`/`hashTarget`/`signatureOf`, same pre-order descent (so
 * nested declarations like methods are found) — only it collects all names
 * instead of stopping at one.
 */
export async function indexSymbols(
  source: string,
  lang: LangId,
): Promise<Map<string, ResolvedSymbol>> {
  const language = await loadLanguage(lang);
  sharedParser ??= new Parser();
  sharedParser.setLanguage(language);
  const tree = sharedParser.parse(source);
  const out = new Map<string, ResolvedSymbol>();
  if (!tree) return out;
  try {
    const visit = (node: Node) => {
      if (SKIP_SUBTREES.has(node.type)) return;
      const name = declarationName(node);
      if (name && !out.has(name)) {
        const target = hashTarget(node);
        out.set(name, {
          startLine: target.startPosition.row + 1,
          endLine: target.endPosition.row + 1,
          text: target.text,
          signature: signatureOf(node),
        });
      }
      for (let i = 0; i < node.namedChildCount; i++) {
        const child = node.namedChild(i);
        if (child) visit(child);
      }
    };
    visit(tree.rootNode);
    return out;
  } finally {
    tree.delete();
  }
}

/**
 * Regex declaration-finder: scans top-down for the first line matching common
 * declaration shapes. Best-effort, no AST — the fallback for the ~18 file types
 * the source viewer allows but tree-sitter can't parse. Lifted out of
 * `/api/source` so it stays one copy behind {@link locateSymbolLine}.
 */
function regexLocate(body: string, symbol: string): number | null {
  const safe = symbol.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const patterns = [
    new RegExp(`(?:^|\\s)(?:export\\s+)?(?:async\\s+)?function\\s+${safe}\\b`),
    new RegExp(`(?:^|\\s)(?:export\\s+)?class\\s+${safe}\\b`),
    new RegExp(`(?:^|\\s)(?:export\\s+)?(?:const|let|var)\\s+${safe}\\b`),
    new RegExp(`(?:^|\\s)(?:export\\s+)?(?:type|interface|enum)\\s+${safe}\\b`),
    new RegExp(`(?:^|\\s)def\\s+${safe}\\b`),
    new RegExp(`(?:^|\\s)class\\s+${safe}\\b`),
    new RegExp(`^\\s*${safe}\\s*[:=]`),
    new RegExp(`^\\s*${safe}\\s*\\(`),
  ];
  const lines = body.split("\n");
  for (let i = 0; i < lines.length; i++) {
    for (const re of patterns) {
      if (re.test(lines[i])) return i + 1;
    }
  }
  return null;
}

/**
 * The 1-based line where `symbol` is most likely declared in `body`. Tree-sitter
 * is authoritative wherever it can parse the file ({@link langForPath}); the
 * regex {@link regexLocate} is the fallback for the file types it can't. This is
 * the one symbol locator shared by drift and the `/api/source` viewer (COD-45),
 * so the two can no longer disagree on a parseable file's symbol.
 */
export async function locateSymbolLine(
  body: string,
  path: string,
  symbol: string,
): Promise<number | null> {
  const lang = langForPath(path);
  if (lang) {
    try {
      const resolved = await defaultSymbolResolver(body, lang, symbol);
      if (resolved) return resolved.startLine;
    } catch {
      // Parser failure (rare) — fall through to the regex.
    }
  }
  return regexLocate(body, symbol);
}
