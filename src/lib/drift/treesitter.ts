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
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { MAX_CITED_FILE_BYTES } from "./read-source";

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
 * codebase's. Homes, tried in order:
 *
 *   1. `process.cwd()/node_modules` — the dev server and the standalone web
 *      bundle, both of which run with cwd at CodeWiki's root/dist.
 *   2. next to this module, and *one level above* it — the `codewiki-mcp`
 *      bundle, which an external agent spawns with cwd set to the *target
 *      repo*, where (1) points at a node_modules that has never heard of
 *      tree-sitter. `scripts/build-mcp.mjs` vendors the grammars into
 *      `dist/node_modules` (shared with the Next standalone server), so
 *      `dist/mcp/server.mjs` reaches them via the parent — hence both probes,
 *      which also covers a bundle emitted straight into `dist/`. Without this
 *      fallback, every symbol resolution in the live endpoint fails on a
 *      published install (drift capture silently no-ops; save_page's strict
 *      validation rejects valid citations).
 *
 * The candidate list is {@link grammarSearchPaths} — pure, so the layouts can
 * be pinned by test instead of only by a published install going quiet.
 */
export function grammarSearchPaths(
  cwd: string,
  /** Directory of the running module; null when the format has no `import.meta`. */
  here: string | null,
  rel: string,
): string[] {
  const candidates = [resolve(cwd, "node_modules", rel)];
  if (here !== null) {
    candidates.push(
      resolve(here, "node_modules", rel), // dist/server.mjs → dist/node_modules
      resolve(here, "..", "node_modules", rel), // dist/mcp/server.mjs → dist/node_modules
      resolve(here, "..", "..", "..", "node_modules", rel), // src/lib/drift → repo root (tsx dev)
    );
  }
  return candidates;
}

function appNodeModules(rel: string): string {
  let here: string | null = null;
  try {
    here = dirname(fileURLToPath(import.meta.url));
  } catch {
    // import.meta.url unavailable in this module format — cwd is the answer.
  }
  const candidates = grammarSearchPaths(process.cwd(), here, rel);
  return candidates.find(existsSync) ?? candidates[0];
}

type TreeSitterRuntime = {
  init: (locateFile: () => string) => Promise<void>;
  load: (path: string) => Promise<Language>;
};

const defaultRuntime: TreeSitterRuntime = {
  init: (locateFile) => Parser.init({ locateFile }),
  load: (path) => Language.load(path),
};

let runtime: TreeSitterRuntime = defaultRuntime;
let runtimeInit: Promise<void> | null = null;
const langCache = new Map<LangId, Promise<Language>>();
let sharedParser: Parser | null = null;

/**
 * Start one shared runtime initialization. Rejected promises are removed only
 * if they are still the current entry, so a later caller retries while
 * concurrent callers continue to share the failed attempt.
 */
function initRuntime(): Promise<void> {
  if (runtimeInit) return runtimeInit;
  const adapter = runtime;
  const candidate = Promise.resolve().then(() =>
    adapter.init(() => appNodeModules("web-tree-sitter/web-tree-sitter.wasm")),
  );
  runtimeInit = candidate;
  void candidate.catch(() => {
    if (runtimeInit === candidate) runtimeInit = null;
  });
  return candidate;
}

/** Load one grammar once, evicting a failed load so the next call retries. */
async function loadLanguage(id: LangId): Promise<Language> {
  await initRuntime();
  let lang = langCache.get(id);
  if (!lang) {
    const adapter = runtime;
    const candidate = Promise.resolve().then(() =>
      adapter.load(appNodeModules(GRAMMAR_WASM[id])),
    );
    lang = candidate;
    langCache.set(id, candidate);
    void candidate.catch(() => {
      if (langCache.get(id) === candidate) langCache.delete(id);
    });
  }
  return lang;
}

/**
 * Test seam for retrying runtime/grammar failures without depending on a
 * missing WASM file. Production callers should use {@link resolveSymbol}; the
 * seam is intentionally underscored so it is not part of the MCP contract.
 */
export function _setTreeSitterRuntimeForTests(
  overrides: Partial<TreeSitterRuntime>,
): void {
  runtime = { ...defaultRuntime, ...overrides };
  runtimeInit = null;
  langCache.clear();
  sharedParser = null;
}

/** Reset the runtime seam and all memoized initialization state. */
export function _resetTreeSitterRuntimeForTests(): void {
  runtime = defaultRuntime;
  runtimeInit = null;
  langCache.clear();
  sharedParser = null;
}

/** Test-only access to the memoized grammar loader. */
export function _loadLanguageForTests(id: LangId): Promise<Language> {
  return loadLanguage(id);
}

/**
 * Parse `source` with the grammar for `lang` and hand the root node to `fn`,
 * deleting the tree afterward. The shared parser is reused across calls. The
 * setLanguage → parse → callback critical section is synchronous, so concurrent
 * callers cannot interleave it on the JavaScript thread; async callers still
 * overlap their I/O and language loading before entering this section.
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
   * Declaration head — the text before the body for anything function-shaped
   * (including `const f = (…) => …`, whose body hangs off the initializer),
   * otherwise the first line. What `signature_hash` is computed over.
   */
  signature: string;
  /**
   * Name of the nearest enclosing declaration (class, namespace, the const a
   * method literal hangs off), or null at file scope. What lets a dotted
   * citation pick the declaration it actually names — see
   * {@link selectDeclaration}. Absent on hand-built fakes.
   */
  container?: string | null;
  /**
   * Set when the citation's name matched several declarations and none could
   * be singled out; the declaration returned is only the first one. Drift
   * reports this as *unknown* rather than comparing a hash against a
   * declaration it guessed at. When available, these are the enclosing
   * containers that can turn the bare name into an unambiguous citation.
   */
  ambiguous?: boolean;
  ambiguousContainers?: string[];
};

/**
 * Actionable guidance shared by capture, strict authoring, refresh, and drift
 * when a bare symbol names more than one declaration.
 */
export function symbolAmbiguityGuidance(
  symbol: string,
  containers: readonly string[] = [],
): string {
  const bare = symbol.slice(symbol.lastIndexOf(".") + 1);
  const examples = [...new Set(containers)].map((container) => `${container}.${bare}`);
  if (examples.length > 0) {
    return `qualify it as ${examples.join(" or ")}.`;
  }
  return `qualify it with its enclosing container (for example Container.${bare}).`;
}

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
 * citation anchors. Named declarations (functions/classes/methods) still
 * pass through, so a genuinely nested named declaration remains citable.
 */
const FUNCTION_SCOPE_TYPES = new Set([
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

function isInsideFunctionScope(node: Node): boolean {
  let current = node.parent;
  while (current) {
    if (FUNCTION_SCOPE_TYPES.has(current.type)) return true;
    current = current.parent;
  }
  return false;
}

function declarationName(node: Node): string | null {
  if (DECLARATION_TYPES.has(node.type)) {
    const named =
      node.childForFieldName("name") ?? node.childForFieldName("property");
    if (named) return named.text;
    // JavaScript class fields use a `property_identifier` as their first
    // named child rather than exposing a `name` field.
    if (node.type === "field_definition" || node.type === "property_definition") {
      return node.namedChild(0)?.text ?? null;
    }
    return null;
  }
  // `const foo = ...` — the declarator carries the name; hashTarget chooses
  // the whole statement for a standalone declaration and this declarator for
  // a multi-declarator group so the initializer is covered without siblings.
  if (node.type === "variable_declarator") {
    if (isInsideFunctionScope(node)) return null;
    return node.childForFieldName("name")?.text ?? null;
  }
  // Python module-level `FOO = ...`
  if (node.type === "assignment" || node.type === "assignment_expression") {
    if (isInsideFunctionScope(node)) return null;
    const left = node.childForFieldName("left");
    if (left?.type === "identifier") return left.text;
  }
  return null;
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
 * export wrapper when one exists), preserving the original citation contract.
 * In a grouped declaration, however, hashing that parent would make a sibling
 * edit stale every symbol in the group. The individual declarator/spec is the
 * target instead, and its source range follows the same boundary.
 */
function hashTarget(node: Node): Node {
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

function signatureOf(node: Node): string {
  const body = node.childForFieldName("body");
  if (body && body.startIndex > node.startIndex) {
    return node.text.slice(0, body.startIndex - node.startIndex).trim();
  }
  // `export const f = (…) => …` — the dominant declaration form here — parses
  // to a `variable_declarator`, which has no `body` field. The first-line rule
  // below would then return the *whole* declaration for a one-line arrow (body
  // included, so `signature_hash` tracks the body and ADR-0002's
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
  /**
   * The cited file's project-relative path, when the caller knows it. Purely a
   * stable identity for resolvers that memoize per file (the drift sweep) —
   * resolution itself depends only on `source`/`lang`/`symbol`.
   */
  path?: string,
) => Promise<ResolvedSymbol | null>;

/**
 * Every declaration in `source`, grouped by bare name in document order.
 *
 * One parse answers every citation in a file: the drift sweep cites many
 * symbols per file (COD-perf: ~3.4x symbol citations per distinct file), and a
 * per-citation resolver would re-parse for each. {@link resolveSymbol} is this
 * plus {@link selectDeclaration}, so the two paths cannot drift apart.
 *
 * Every same-named declaration is kept, not just the first: which one a
 * citation means is {@link selectDeclaration}'s decision, and it needs to see
 * that there was a choice at all.
 */
export async function indexSymbols(
  source: string,
  lang: LangId,
): Promise<Map<string, ResolvedSymbol[]>> {
  const bytes = Buffer.byteLength(source, "utf8");
  if (bytes > MAX_CITED_FILE_BYTES) {
    throw new OversizedSourceError(bytes, MAX_CITED_FILE_BYTES);
  }
  const key = `${lang}\0${createHash("sha1").update(source).digest("hex")}`;
  const hit = indexCache.get(key);
  if (hit) {
    // Refresh recency: re-insert so the hottest files survive eviction.
    indexCache.delete(key);
    indexCache.set(key, hit);
    return hit;
  }
  const idx = indexSymbolsUncached(source, lang);
  indexCache.set(key, idx);
  // A rejected parse (missing grammar WASM, runtime init failure) must not be
  // pinned as the permanent answer for these bytes — the next call retries.
  idx.catch(() => indexCache.delete(key));
  if (indexCache.size > MAX_SYMBOL_INDEX_ENTRIES) {
    const oldest = indexCache.keys().next().value;
    if (oldest !== undefined) indexCache.delete(oldest);
  }
  return idx;
}

/**
 * Process-level, content-keyed memo for {@link indexSymbols} (COD-perf), in the
 * same discipline as the page parse cache in `wiki-pages.ts`: keyed by a hash
 * of the source bytes — never by path or time — so a changed file re-parses by
 * construction and nothing stale can ever be served. The sweep-scoped resolver
 * in `check.ts` already dedupes parses *within* one sweep; this cache is what
 * makes *repeat* sweeps (every sidebar refetch, drift-page load, reader
 * navigation) re-parse only files whose bytes actually changed, while still
 * reading every file fresh from disk — the snapshot read stays the
 * correctness boundary, only the pure parse is skipped.
 *
 * The cached Map is shared by reference: every consumer resolves through
 * {@link selectDeclaration}, which takes a ReadonlyMap — nothing mutates it.
 * Sized above the distinct-cited-file count of a large wiki (~330 here) so the
 * steady-state sweep never thrashes.
 */
export const MAX_SYMBOL_INDEX_ENTRIES = 512;
const indexCache = new Map<string, Promise<Map<string, ResolvedSymbol[]>>>();

/** Deterministic guard used when callers bypass the project-file reader. */
export class OversizedSourceError extends Error {
  readonly bytes: number;
  readonly limit: number;

  constructor(bytes: number, limit: number) {
    super(
      `Cited source exceeds the ${limit}-byte budget (observed at least ${bytes} bytes).`,
    );
    this.name = "OversizedSourceError";
    this.bytes = bytes;
    this.limit = limit;
  }
}

/** Test/diagnostic hook. */
export function _clearSymbolIndexCache(): void {
  indexCache.clear();
}

/** Test-only cache-size probe for retention-boundary assertions. */
export function _symbolIndexCacheSizeForTests(): number {
  return indexCache.size;
}

async function indexSymbolsUncached(
  source: string,
  lang: LangId,
): Promise<Map<string, ResolvedSymbol[]>> {
  const language = await loadLanguage(lang);
  sharedParser ??= new Parser();
  sharedParser.setLanguage(language);
  const tree = sharedParser.parse(source);
  const out = new Map<string, ResolvedSymbol[]>();
  if (!tree) return out;
  try {
    const visit = (node: Node, container: string | null) => {
      if (SKIP_SUBTREES.has(node.type)) return;
      const name = declarationName(node);
      if (name) {
        const target = hashTarget(node);
        const entry: ResolvedSymbol = {
          startLine: target.startPosition.row + 1,
          endLine: target.endPosition.row + 1,
          text: target.text,
          signature: signatureOf(node),
          container,
        };
        const siblings = out.get(name);
        if (siblings) siblings.push(entry);
        else out.set(name, [entry]);
      }
      // A declaration's own name scopes everything below it, so a method knows
      // the class (or the const holding the object literal) it belongs to.
      const inner = name ?? container;
      for (let i = 0; i < node.namedChildCount; i++) {
        const child = node.namedChild(i);
        if (child) visit(child, inner);
      }
    };
    visit(tree.rootNode, null);
    return out;
  } finally {
    tree.delete();
  }
}

/**
 * Pick the declaration a citation names, or null when the file declares no
 * such name — which is what Broken means.
 *
 * First-in-document-order used to win outright, which was a silent lie
 * whenever one file declared the same bare name twice (a class method above an
 * exported function, two object literals' methods): drift compared the
 * captured hash against the *other* declaration and reported Fresh however
 * much the cited one changed. The rule is now explicit, most specific first:
 *
 *   - a dotted citation ("Class.method") narrows to declarations enclosed by
 *     `Class` — the qualifier used to be thrown away;
 *   - a bare citation prefers the file-scope declaration, so `handle` means the
 *     exported function, not the same-named method of a class above it (and a
 *     Java class isn't ambiguous with its own constructor);
 *   - anything still tied comes back flagged {@link ResolvedSymbol.ambiguous},
 *     so drift can report *unknown* instead of guessing.
 */
export function selectDeclaration(
  index: ReadonlyMap<string, readonly ResolvedSymbol[]>,
  symbol: string,
): ResolvedSymbol | null {
  const dot = symbol.lastIndexOf(".");
  const wanted = dot === -1 ? symbol : symbol.slice(dot + 1);
  const prefix = dot === -1 ? "" : symbol.slice(0, dot);
  const qualifier = prefix.slice(prefix.lastIndexOf(".") + 1);

  const all = index.get(wanted);
  if (!all || all.length === 0) return null;
  if (all.length === 1) return all[0];

  const scoped = qualifier ? all.filter((d) => d.container === qualifier) : [];
  if (scoped.length === 1) return scoped[0];
  const pool = scoped.length > 1 ? scoped : all;

  const fileScope = pool.filter((d) => d.container == null);
  if (fileScope.length === 1) return fileScope[0];

  const ambiguousContainers = [
    ...new Set(
      pool
        .map((declaration) => declaration.container)
        .filter((container): container is string => !!container),
    ),
  ];
  return {
    ...pool[0],
    ambiguous: true,
    ...(ambiguousContainers.length > 0 ? { ambiguousContainers } : {}),
  };
}

/**
 * Resolve a symbol name in `source` against the current tree: one parse, then
 * {@link selectDeclaration}'s disambiguation. Null when the symbol no longer
 * exists in this file.
 */
export async function resolveSymbol(
  source: string,
  lang: LangId,
  symbol: string,
): Promise<ResolvedSymbol | null> {
  return selectDeclaration(await indexSymbols(source, lang), symbol);
}

/** The canonical SymbolResolver — the real tree-sitter adapter. */
export const defaultSymbolResolver: SymbolResolver = resolveSymbol;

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
