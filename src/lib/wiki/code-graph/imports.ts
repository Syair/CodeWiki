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
 * Build the weighted, directed import edges for a set of repo-relative files.
 * `read` loads a file's source; failures are skipped (a file that can't be read
 * just contributes no edges). Excluded paths are dropped before anything else.
 */
export async function buildImportEdges(
  allFiles: readonly string[],
  read: (path: string) => Promise<string>,
  opts: {
    alias?: Record<string, string>;
    onFileProgress?: (progress: { completed: number; total: number }) => void;
  } = {},
): Promise<{ nodes: string[]; edges: ImportEdge[] }> {
  const nodes = allFiles.filter(
    (f) => langForPath(f) !== null && !isExcluded(f),
  );
  const readableNodes = nodes.filter((file) => {
    const lang = langForPath(file);
    return lang !== null && SUPPORTED.has(lang);
  });
  const fileSet = new Set(nodes);
  const weights = new Map<string, number>(); // "from\0to" -> weight
  let completed = 0;
  opts.onFileProgress?.({ completed, total: readableNodes.length });

  for (const file of readableNodes) {
    const lang = langForPath(file);
    if (!lang) continue;
    const kind: "js" | "py" = lang === "python" ? "py" : "js";
    let source: string;
    try {
      source = await read(file);
    } catch {
      completed += 1;
      opts.onFileProgress?.({ completed, total: readableNodes.length });
      continue;
    }
    const specs = await extractSpecifiers(source, lang);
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
  return { nodes, edges };
}
