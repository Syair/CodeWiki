/**
 * Import extraction for the bootstrap code-graph (ADR-0022, COD-34).
 *
 * Turns a set of source files into the *edges* of a file/import graph: an edge
 * `A → B` (weighted by import count) whenever file A imports file B, where B is
 * another file **in the same repo**. External-package imports are dropped — an
 * edge to `react` or `next/link` would collapse every consumer into one giant
 * community and defeat the partition.
 *
 * Specifiers are read with tree-sitter (reusing the grammars already loaded for
 * drift, `src/lib/drift/treesitter.ts`); resolution is path arithmetic against
 * the known file set (try the extension/index candidates, honour the `@/` →
 * `src/` style alias). Languages beyond TS/JS/Python extract no edges yet and
 * are a documented follow-up on COD-34.
 */

import { withTree, langForPath, type LangId } from "@/lib/drift/treesitter";
import type { Node } from "web-tree-sitter";

/** A directed, weighted import edge between two repo-relative file paths. */
export type ImportEdge = { from: string; to: string; weight: number };

/** Languages whose imports we resolve today. Others parse but yield no edges. */
const SUPPORTED: ReadonlySet<LangId> = new Set<LangId>([
  "typescript",
  "tsx",
  "javascript",
  "python",
]);

/**
 * Paths excluded from the graph entirely (ADR-0022: "the exclude set is
 * load-bearing"). An authoritative partition over test/config/generated/vendored
 * nodes yields polluted Areas, so these never become nodes *or* edge endpoints.
 *
 * This is **fixed module policy**, not a caller-tunable option — deliberately
 * unlike `alias`, which varies per repo (path-alias conventions differ). The
 * exclude set is a quality guard the bootstrap owns; it is exported only so it
 * can be unit-tested (COD-46).
 */
export const DEFAULT_EXCLUDE: readonly RegExp[] = [
  /(^|\/)node_modules\//,
  /(^|\/)\.next\//,
  /(^|\/)dist\//,
  /(^|\/)build\//,
  /(^|\/)coverage\//,
  /(^|\/)__tests__\//,
  /(^|\/)__mocks__\//,
  /(^|\/)__snapshots__\//,
  /\.(test|spec)\.[cm]?[jt]sx?$/,
  /\.d\.ts$/,
  /\.config\.[cm]?[jt]s$/,
  /(^|\/)(vitest|next|eslint|tailwind|postcss)\.config\./,
];

export function isExcluded(
  path: string,
  exclude: readonly RegExp[] = DEFAULT_EXCLUDE,
): boolean {
  return exclude.some((re) => re.test(path));
}

/**
 * Node eligibility — the one predicate the build and the import-graph cache
 * key share. If the key filtered differently from the build, a cached graph
 * could survive a change to a real node (or be rotated by a non-node, the
 * wiki-commit disease this predicate exists to cure); a single definition
 * makes the key's input set the build's input set by construction.
 */
export function isGraphNodePath(path: string): boolean {
  return langForPath(path) !== null && !isExcluded(path);
}

/**
 * Version of the graph-input *policy* folded into the import-graph cache key
 * **and stamped into every persisted extraction memo entry**. File lists and
 * blob shas cannot see a policy change — editing `DEFAULT_EXCLUDE`, the
 * supported-language set, the alias default, or extraction semantics changes
 * the graph for identical bytes (ADR-0022: the exclude set is load-bearing) —
 * so bump this literal whenever that policy moves. The key-level fold alone
 * would not be enough: a stale artifact's memo is deliberately fed into
 * rebuilds when the key mismatches (that is the per-file fast path), so
 * without the per-entry stamp a policy bump would rebuild the graph from
 * old-semantics specifiers for every byte-unchanged file and persist it under
 * the new key. Reuse therefore requires the entry's `policy` to equal the
 * live version.
 */
export const IMPORT_GRAPH_POLICY_VERSION = "1";

/** Extension/index candidates tried when resolving an extensionless specifier. */
const CANDIDATE_SUFFIXES: Record<"js" | "py", readonly string[]> = {
  js: [
    "",
    ".ts",
    ".tsx",
    ".js",
    ".jsx",
    ".mjs",
    ".cjs",
    "/index.ts",
    "/index.tsx",
    "/index.js",
    "/index.jsx",
  ],
  py: ["", ".py", "/__init__.py"],
};

function unquote(text: string): string {
  const t = text.trim();
  if (t.length >= 2 && /^['"`]/.test(t)) return t.slice(1, -1);
  return t;
}

/** Collapse `a/b/../c` and `./` segments in a POSIX-style repo-relative path. */
function normalizePath(path: string): string {
  const parts = path.split("/");
  const out: string[] = [];
  for (const p of parts) {
    if (p === "" || p === ".") continue;
    if (p === "..") out.pop();
    else out.push(p);
  }
  return out.join("/");
}

function dirOf(path: string): string {
  const i = path.lastIndexOf("/");
  return i === -1 ? "" : path.slice(0, i);
}

/**
 * Resolve one import specifier against the repo's file set. Returns the matched
 * repo-relative path, or null when the specifier is external or unresolvable.
 *
 * `alias` maps a prefix to a repo dir (default `@/` → `src/`, the convention in
 * this codebase and most Next.js projects).
 */
export function resolveSpecifier(
  importer: string,
  specifier: string,
  files: ReadonlySet<string>,
  opts: { alias?: Record<string, string>; kind?: "js" | "py" } = {},
): string | null {
  const alias = opts.alias ?? { "@/": "src/" };
  const kind = opts.kind ?? "js";

  let base: string | null = null;
  if (specifier.startsWith(".")) {
    // Relative import — resolve against the importer's directory.
    base = normalizePath(`${dirOf(importer)}/${specifier}`);
  } else {
    for (const [prefix, target] of Object.entries(alias)) {
      if (specifier.startsWith(prefix)) {
        base = normalizePath(target + specifier.slice(prefix.length));
        break;
      }
    }
  }
  if (base === null) return null; // bare specifier → external package

  for (const suffix of CANDIDATE_SUFFIXES[kind]) {
    const cand = normalizePath(base + suffix);
    if (files.has(cand)) return cand;
  }
  return null;
}

/** Walk an import/from node tree and collect raw module specifiers. */
function collectSpecifiers(root: Node, lang: LangId): string[] {
  const out: string[] = [];
  const py = lang === "python";

  const visit = (node: Node) => {
    if (py) {
      if (node.type === "import_from_statement") {
        // `from .x import y` — the module sits in the module_name field; a
        // `relative_import` keeps its leading dots, which resolution needs.
        const mod = node.childForFieldName("module_name");
        if (mod) out.push(mod.text);
      }
      // Plain `import a.b` is almost always a package, not an intra-repo file;
      // resolution will simply miss it, which is the right outcome.
    } else {
      if (node.type === "import_statement" || node.type === "export_statement") {
        const src = node.childForFieldName("source");
        if (src) out.push(unquote(src.text));
      } else if (node.type === "call_expression") {
        // `require("x")` and dynamic `import("x")`.
        const fn = node.childForFieldName("function");
        if (fn && (fn.text === "require" || fn.type === "import")) {
          const args = node.childForFieldName("arguments");
          const first = args?.namedChild(0);
          if (first && first.type === "string") out.push(unquote(first.text));
        }
      }
    }
    for (let i = 0; i < node.namedChildCount; i++) {
      const child = node.namedChild(i);
      if (child) visit(child);
    }
  };
  visit(root);
  return out;
}

/** Extract raw import specifiers from one source file (no resolution). */
export async function extractSpecifiers(
  source: string,
  lang: LangId,
): Promise<string[]> {
  if (!SUPPORTED.has(lang)) return [];
  return (await withTree(source, lang, (root) => collectSpecifiers(root, lang))) ?? [];
}

/**
 * One file's memoized extraction: the identity of the bytes it was parsed
 * from, the extractor policy that parsed them, plus the raw specifiers.
 * `extractSpecifiers` is pure over (content, lang) *for a fixed policy*, so an
 * entry stands in for the tree-sitter pass only when both its identity and its
 * `policy` still match — identity alone would let old-semantics specifiers
 * outlive an {@link IMPORT_GRAPH_POLICY_VERSION} bump via the cross-key memo
 * path.
 */
export type SpecifierExtraction = {
  /** Content identity (blob sha or working-tree digest) of the parsed source. */
  identity: string;
  /** {@link IMPORT_GRAPH_POLICY_VERSION} at extraction time; reuse requires equality. */
  policy: string;
  kind: "js" | "py";
  specifiers: string[];
};

/**
 * Build the weighted, directed import edges for a set of repo-relative files.
 * `read` loads a file's source; failures are skipped (a file that can't be read
 * just contributes no edges). Excluded paths are dropped before anything else.
 *
 * When `identities`/`memo` are supplied, files whose identity is unchanged
 * reuse their memoized specifiers instead of re-parsing — the per-file seam
 * that keeps one edited file from re-parsing the whole repo. Resolution is
 * deliberately **global on every build**: a file add or delete changes what an
 * unchanged specifier resolves to, and it is pure path arithmetic, so only
 * extraction is memoized. Graph output is identical with or without the memo.
 */
export async function buildImportEdges(
  allFiles: readonly string[],
  read: (path: string) => Promise<string>,
  opts: {
    alias?: Record<string, string>;
    onFileProgress?: (progress: { completed: number; total: number }) => void;
    /** Current content identity per path; enables the extraction memo. */
    identities?: ReadonlyMap<string, string>;
    /** Prior extraction; a file re-parses only when its identity moved. */
    memo?: ReadonlyMap<string, SpecifierExtraction>;
  } = {},
): Promise<{
  nodes: string[];
  edges: ImportEdge[];
  /** Fresh memo for persisting — only files with a supplied identity appear. */
  extraction: Map<string, SpecifierExtraction>;
}> {
  const nodes = allFiles.filter(isGraphNodePath);
  const readableNodes = nodes.filter((file) => {
    const lang = langForPath(file);
    return lang !== null && SUPPORTED.has(lang);
  });
  const fileSet = new Set(nodes);
  const weights = new Map<string, number>(); // "from\0to" -> weight
  const extraction = new Map<string, SpecifierExtraction>();
  let completed = 0;
  opts.onFileProgress?.({ completed, total: readableNodes.length });

  for (const file of readableNodes) {
    const lang = langForPath(file);
    if (!lang) continue;
    const kind: "js" | "py" = lang === "python" ? "py" : "js";
    const identity = opts.identities?.get(file);
    const prior = identity !== undefined ? opts.memo?.get(file) : undefined;
    let specs: string[];
    if (
      prior &&
      prior.identity === identity &&
      prior.kind === kind &&
      prior.policy === IMPORT_GRAPH_POLICY_VERSION
    ) {
      specs = prior.specifiers;
    } else {
      let source: string;
      try {
        source = await read(file);
      } catch {
        completed += 1;
        opts.onFileProgress?.({ completed, total: readableNodes.length });
        continue;
      }
      specs = await extractSpecifiers(source, lang);
    }
    if (identity !== undefined) {
      extraction.set(file, {
        identity,
        policy: IMPORT_GRAPH_POLICY_VERSION,
        kind,
        specifiers: specs,
      });
    }
    for (const spec of specs) {
      const to = resolveSpecifier(file, spec, fileSet, { alias: opts.alias, kind });
      if (!to || to === file) continue;
      const key = `${file}\0${to}`;
      weights.set(key, (weights.get(key) ?? 0) + 1);
    }
    completed += 1;
    opts.onFileProgress?.({ completed, total: readableNodes.length });
  }

  const edges: ImportEdge[] = [];
  for (const [key, weight] of weights) {
    const [from, to] = key.split("\0");
    edges.push({ from, to, weight });
  }
  return { nodes, edges, extraction };
}
