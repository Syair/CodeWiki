/**
 * The tree-sitter WASM runtime (ADR-0001): grammar discovery, one-time runtime
 * init, memoized grammar loading, and the one parse primitive every consumer
 * goes through.
 *
 * A Reference cites a symbol by name in a specific file; resolving that name
 * against the *current* source is `symbol-index.ts`, using the per-grammar node
 * knowledge in `languages.ts`. v1 languages were TypeScript/JavaScript and
 * Python, per ADR-0001; Go, Rust, and Java were added on the same mechanism.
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
 *      validation rejects valid References).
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
      resolve(here, "..", "node_modules", rel), // dist/mcp/server.mjs, dist/cli/cli.mjs → dist/node_modules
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
 * missing WASM file. Production callers should use `resolveSymbol`; the seam is
 * intentionally underscored so it is not part of the MCP contract.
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
