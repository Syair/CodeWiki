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
 * `src/` style alias). Python specifiers are dotted module syntax, not paths:
 * leading dots walk up packages and the remainder maps dots → slashes; absolute
 * modules try the repo root first, then a unique-suffix match so a nested
 * source root (`backend/app/...` addressed as `app....`) still resolves without
 * per-repo configuration. Languages beyond TS/JS/Python extract no edges yet
 * and are a documented follow-up on COD-34.
 */

import { open, readFile } from "node:fs/promises";
import { dirname, relative, resolve as resolveFs } from "node:path";
import { withTree, langForPath, type LangId } from "@/lib/drift/treesitter";
import type { Node } from "web-tree-sitter";
import { toPosixPath } from "@/lib/util/path";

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
 * The same set, for a reader that must say when a file falls outside it:
 * impact analysis (COD-210) reports a changed Go file's dependents as
 * unsearched rather than as none.
 */
export const IMPORT_GRAPH_LANGS: ReadonlySet<LangId> = SUPPORTED;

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
  // Cross-language vendored trees and generated/build roots.  These are
  // complete path segments so names such as `vendorized/` or `outcome/` stay
  // in the universe.
  /(^|\/)(vendor|third_party|target|out|gen|generated)(\/|$)/,
  /(^|\/)\.next\//,
  /(^|\/)dist\//,
  /(^|\/)build\//,
  /(^|\/)coverage\//,
  /(^|\/)__tests__\//,
  /(^|\/)__mocks__\//,
  /(^|\/)__snapshots__\//,
  /\.(test|spec)\.[cm]?[jt]sx?$/,
  /\.d\.[cm]?ts$/,
  /\.config\.[cm]?[jt]s$/,
  /(^|\/)(vitest|next|eslint|tailwind|postcss)\.config\./,
  // Cross-language test/generated/minified basenames.  Keep the slash anchor
  // so a directory or a similarly named source (e.g. `contest.go`) is not
  // accidentally removed from the coverage denominator.
  /(^|\/)[^/]+_test\.go$/,
  /(^|\/)[^/]*Test\.java$/,
  /(^|\/)[^/]+\.pb\.go$/,
  /(^|\/)[^/]+\.gen\.[^/]+$/,
  /(^|\/)[^/]+\.min\.js$/,
  // Python test conventions: pytest collects tests/ trees, test_*.py /
  // *_test.py modules, and per-directory conftest.py fixture files.
  /(^|\/)tests?\//,
  /(^|\/)test_[^/]*\.py$/,
  /_test\.py$/,
  /(^|\/)conftest\.py$/,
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
export const IMPORT_GRAPH_POLICY_VERSION = "6";

/** Maximum source bytes admitted to the tree-sitter import extractor. */
export const MAX_IMPORT_SOURCE_BYTES = 2_000_000;
/** Default and safe upper bound for concurrent source reads/parses. */
export const DEFAULT_IMPORT_CONCURRENCY = 8;
export const MAX_IMPORT_CONCURRENCY = 32;
const IMPORT_READ_CHUNK_BYTES = 64 * 1024;

/**
 * Read one source file without ever allocating a buffer proportional to an
 * untrusted file's reported size.  The stat is only an early rejection; the
 * capped read also catches a file that grows while it is being read.
 */
export async function readImportSourceFile(path: string): Promise<string> {
  const handle = await open(path, "r");
  try {
    const size = (await handle.stat()).size;
    if (size > MAX_IMPORT_SOURCE_BYTES) {
      throw new Error(
        `Import source exceeds the ${MAX_IMPORT_SOURCE_BYTES}-byte limit: ${path}`,
      );
    }
    const chunks: Buffer[] = [];
    let total = 0;
    while (total <= MAX_IMPORT_SOURCE_BYTES) {
      const remaining = MAX_IMPORT_SOURCE_BYTES + 1 - total;
      const length = Math.min(IMPORT_READ_CHUNK_BYTES, remaining);
      const buffer = Buffer.allocUnsafe(length);
      const { bytesRead } = await handle.read(buffer, 0, length, total);
      if (bytesRead === 0) break;
      chunks.push(buffer.subarray(0, bytesRead));
      total += bytesRead;
    }
    if (total > MAX_IMPORT_SOURCE_BYTES) {
      throw new Error(
        `Import source exceeds the ${MAX_IMPORT_SOURCE_BYTES}-byte limit: ${path}`,
      );
    }
    return Buffer.concat(chunks, total).toString("utf8");
  } finally {
    await handle.close().catch(() => {});
  }
}

function boundedConcurrency(value: number | undefined): number {
  if (!Number.isFinite(value)) return DEFAULT_IMPORT_CONCURRENCY;
  return Math.max(1, Math.min(MAX_IMPORT_CONCURRENCY, Math.floor(value!)));
}

/** Extension/index candidates tried when resolving an extensionless specifier. */
const CANDIDATE_SUFFIXES: Record<"js" | "py", readonly string[]> = {
  js: [
    "",
    ".ts",
    ".mts",
    ".cts",
    ".tsx",
    ".js",
    ".jsx",
    ".mjs",
    ".cjs",
    "/index.ts",
    "/index.mts",
    "/index.cts",
    "/index.tsx",
    "/index.js",
    "/index.jsx",
    "/index.mjs",
    "/index.cjs",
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
 * Module-resolution paths are configuration, not arbitrary filesystem paths.
 * Keep them repo-relative even when a config contains `..`, an absolute path,
 * or a Windows path written from another platform.  Returning `null` for an
 * unsafe candidate makes an import look external rather than allowing it to
 * manufacture an edge outside the tracked file set.
 */
function safeRepoPath(value: string): string | null {
  if (value.includes("\0") || /^[\\/]/.test(value) || /^[A-Za-z]:[\\/]/.test(value)) {
    return null;
  }
  const out: string[] = [];
  for (const part of toPosixPath(value).split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (out.length === 0) return null;
      out.pop();
      continue;
    }
    out.push(part);
  }
  return out.join("/");
}

function safeJoinRepo(base: string, value: string): string | null {
  if (/^[\\/]/.test(value) || /^[A-Za-z]:[\\/]/.test(value)) return null;
  return safeRepoPath(base ? `${base}/${value}` : value);
}

/** Compiler options used by the TypeScript/JavaScript module resolver. */
export type ModuleResolutionOptions = {
  /** Additional prefix aliases, merged after the built-in `@/` alias. */
  alias?: Record<string, string>;
  /** Repo-relative base URL for bare TypeScript/JavaScript imports. */
  baseUrl?: string;
  /** TypeScript `compilerOptions.paths` patterns and their target arrays. */
  paths?: Record<string, readonly string[]>;
};

/** A safe, repo-relative module-resolution config loaded from tsconfig/jsconfig. */
export type ModuleResolutionConfig = {
  baseUrl?: string;
  paths?: Record<string, string[]>;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Strip JSONC comments while preserving string contents. */
function stripJsonComments(source: string): string {
  let out = "";
  let quote: string | null = null;
  let escaped = false;
  let lineComment = false;
  let blockComment = false;
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    const next = source[i + 1];
    if (lineComment) {
      if (ch === "\n" || ch === "\r") {
        lineComment = false;
        out += ch;
      } else {
        out += " ";
      }
      continue;
    }
    if (blockComment) {
      if (ch === "*" && next === "/") {
        blockComment = false;
        out += "  ";
        i++;
      } else {
        out += ch === "\n" || ch === "\r" ? ch : " ";
      }
      continue;
    }
    if (quote) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
    } else if (ch === "/" && next === "/") {
      lineComment = true;
      out += "  ";
      i++;
    } else if (ch === "/" && next === "*") {
      blockComment = true;
      out += "  ";
      i++;
    } else {
      out += ch;
    }
  }
  return out;
}

/** Remove trailing commas outside string literals from JSONC. */
function stripTrailingCommas(source: string): string {
  let out = "";
  let quote: string | null = null;
  let escaped = false;
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (quote) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
      continue;
    }
    if (ch === ",") {
      let j = i + 1;
      while (j < source.length && /\s/.test(source[j])) j++;
      if (source[j] === "}" || source[j] === "]") continue;
    }
    out += ch;
  }
  return out;
}

function parseJsonc(source: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(stripTrailingCommas(stripJsonComments(source))) as unknown;
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

function repoRelativeFsPath(cwd: string, absolutePath: string): string | null {
  const rel = relative(cwd, absolutePath);
  if (!rel || rel === ".") return "";
  return safeRepoPath(rel);
}

function configPathTarget(
  cwd: string,
  configDir: string,
  value: string,
): string | null {
  const dir = repoRelativeFsPath(cwd, configDir);
  if (dir === null) return null;
  return safeJoinRepo(dir, value);
}

type LoadedResolution = ModuleResolutionConfig;

/**
 * Read one JSONC config and its relative `extends` chain. Package extends are
 * intentionally ignored: they resolve through node_modules rather than the
 * target repository and would make the graph depend on an ambient install.
 */
async function readResolutionConfig(
  cwd: string,
  configPath: string,
  seen: Set<string>,
  depth: number,
): Promise<LoadedResolution | null> {
  if (depth > 16 || seen.has(configPath)) return null;
  seen.add(configPath);
  let raw: Record<string, unknown> | null;
  try {
    raw = parseJsonc(await readFile(configPath, "utf8"));
  } catch {
    return null;
  }
  if (!raw) return null;

  let inherited: LoadedResolution = {};
  const extendsRef = raw.extends;
  if (typeof extendsRef === "string" && extendsRef.startsWith(".")) {
    const parentWithoutExt = resolveFs(dirname(configPath), extendsRef);
    const parentRel = repoRelativeFsPath(cwd, parentWithoutExt);
    if (parentRel !== null) {
      const candidates = extendsRef.endsWith(".json")
        ? [parentWithoutExt]
        : [parentWithoutExt, `${parentWithoutExt}.json`];
      for (const candidate of candidates) {
        try {
          inherited =
            (await readResolutionConfig(cwd, candidate, seen, depth + 1)) ?? inherited;
          if (inherited.baseUrl !== undefined || inherited.paths !== undefined) break;
        } catch {
          // An unreadable parent is equivalent to a config with no resolution
          // options; child settings still remain useful.
        }
      }
    }
  }

  const compiler = isRecord(raw.compilerOptions) ? raw.compilerOptions : {};
  const configDir = dirname(configPath);
  const configDirRel = repoRelativeFsPath(cwd, configDir);
  if (configDirRel === null) return inherited;

  let baseUrl = inherited.baseUrl;
  if (typeof compiler.baseUrl === "string") {
    baseUrl = configPathTarget(cwd, configDir, compiler.baseUrl) ?? inherited.baseUrl;
  }

  const configuredPaths = compiler.paths;
  let paths = inherited.paths ? { ...inherited.paths } : undefined;
  if (isRecord(configuredPaths)) {
    const targetBase =
      typeof compiler.baseUrl === "string"
        ? baseUrl ?? configDirRel
        : inherited.baseUrl ?? configDirRel;
    if (baseUrl === undefined) baseUrl = targetBase;
    const own: Record<string, string[]> = {};
    for (const [pattern, rawTargets] of Object.entries(configuredPaths)) {
      const targetList = Array.isArray(rawTargets)
        ? rawTargets.filter((target): target is string => typeof target === "string")
        : typeof rawTargets === "string"
          ? [rawTargets]
          : [];
      const safeTargets = targetList.filter(
        (target) => safeJoinRepo(targetBase, target) !== null,
      );
      if (safeTargets.length > 0) own[pattern] = safeTargets;
    }
    paths = { ...(paths ?? {}), ...own };
  }
  return {
    ...(baseUrl === undefined ? {} : { baseUrl }),
    ...(paths === undefined ? {} : { paths }),
  };
}

/** Load `tsconfig.json` (or `jsconfig.json`) module-resolution options safely. */
export async function loadModuleResolutionConfig(
  cwd: string,
): Promise<ModuleResolutionConfig> {
  for (const name of ["tsconfig.json", "jsconfig.json"]) {
    const path = resolveFs(cwd, name);
    const result = await readResolutionConfig(cwd, path, new Set(), 0);
    if (result) return result;
  }
  return {};
}

/**
 * The tree-sitter Python grammar puts the imported names after the
 * `module_name` child of an `import_from_statement`.  Keep only the source
 * name for aliases (`from . import value as alias`) and treat a wildcard as
 * no name.  This is deliberately a syntax-level helper: resolution still
 * decides whether the name is a real repo module or an attribute exported by
 * the package's `__init__.py`.
 */
function importedPythonNames(node: Node, module: Node): string[] {
  const names: string[] = [];
  let skippedModule = false;
  for (let i = 0; i < node.namedChildCount; i++) {
    const child = node.namedChild(i);
    // web-tree-sitter may return a distinct JS wrapper for the same native
    // node from `childForFieldName`, so identity comparison is not reliable.
    // The grammar places module_name first; skip that first matching child
    // and retain a later import with the same spelling (`from foo import foo`).
    if (!child) continue;
    if (!skippedModule && child.type === module.type && child.text === module.text) {
      skippedModule = true;
      continue;
    }
    if (child.type === "wildcard_import") continue;
    if (child.type === "dotted_name") {
      names.push(child.text);
      continue;
    }
    if (child.type === "aliased_import") {
      const name = child.childForFieldName("name");
      if (name) names.push(name.text);
    }
  }
  return names;
}

/** Join Python module syntax without losing the leading relative dots. */
function joinPythonSpecifier(module: string, name: string): string {
  return module.endsWith(".") ? `${module}${name}` : `${module}.${name}`;
}

/** Return the first exact Python module/package candidate, module-first. */
function exactPythonCandidate(base: string, files: ReadonlySet<string>): string | null {
  for (const suffix of CANDIDATE_SUFFIXES.py) {
    const cand = normalizePath(base + suffix);
    if (files.has(cand)) return cand;
  }
  return null;
}

/**
 * Match an absolute module under a nested source root.  Module files win over
 * package `__init__.py` files deterministically; multiple source-root matches
 * remain ambiguous and are refused rather than guessing an Area edge.
 */
function uniquePythonSuffix(
  slashed: string,
  files: ReadonlySet<string>,
  allowModule = true,
): string | null {
  const moduleSuffix = `/${slashed}.py`;
  const packageSuffix = `/${slashed}/__init__.py`;
  const byRoot = new Map<string, { modules: string[]; packages: string[] }>();
  for (const file of files) {
    const isModule = allowModule && file.endsWith(moduleSuffix);
    const isPackage = file.endsWith(packageSuffix);
    if (!isModule && !isPackage) continue;
    const suffix = isModule ? moduleSuffix : packageSuffix;
    const root = file.slice(0, -suffix.length);
    const match = byRoot.get(root) ?? { modules: [], packages: [] };
    if (isModule) match.modules.push(file);
    if (isPackage) match.packages.push(file);
    byRoot.set(root, match);
  }
  // Distinct source roots are ambiguous even when one happens to use a module
  // file and the other a package initializer.  Within one root, the Python
  // module file has deterministic precedence over its same-name package.
  if (byRoot.size !== 1) return null;
  const [{ modules, packages }] = [...byRoot.values()];
  if (modules.length === 1) return modules[0];
  if (modules.length > 1) return null;
  if (packages.length === 1) return packages[0];
  return null;
}

/**
 * Resolve a Python dotted module specifier. Python specifiers are module
 * syntax, not paths: `from ..a.b import c` names `a.b` two package levels up
 * (one leading dot is the importer's own package; each extra dot climbs one
 * level), and an absolute `a.b.c` is rooted at whatever directory the
 * interpreter's path happens to contain — which for a repo checkout is the
 * repo root or a nested source root (`backend/` holding `app/...`).
 *
 * Relative modules resolve by pure path arithmetic. Absolute modules try the
 * repo root first, then fall back to a suffix match over the file set — and
 * demand the match be *unique*, because a guessed edge into the wrong twin
 * would silently distort the partition while a refused one merely leaves the
 * import unresolved, indistinguishable from an external package.
 */
function resolvePySpecifier(
  importer: string,
  specifier: string,
  files: ReadonlySet<string>,
): string | null {
  const relative = /^(\.+)(.*)$/.exec(specifier);
  if (relative) {
    const ups = relative[1].length - 1;
    const rest = relative[2];
    const importerDir = dirOf(importer);
    const depth = importerDir === "" ? 0 : importerDir.split("/").length;
    // A relative level is measured from the importer's package.  Reaching the
    // repository root would be an "attempted relative import beyond top-level
    // package" in Python; importantly, do not let normalizePath turn it into a
    // plausible root-level edge.
    if (ups >= depth) return null;
    let dir = importerDir;
    for (let i = 0; i < ups; i++) dir = dirOf(dir);
    const base = rest ? `${dir}/${rest.split(".").join("/")}` : dir;
    const direct = exactPythonCandidate(base, files);
    if (direct) return direct;
    return null;
  }

  const slashed = specifier.split(".").join("/");
  const direct = exactPythonCandidate(slashed, files);
  if (direct) return direct;
  return uniquePythonSuffix(slashed, files);
}

/**
 * Resolve one import specifier against the repo's file set. Returns the matched
 * repo-relative path, or null when the specifier is external or unresolvable.
 *
 * `alias` maps a prefix to a repo dir (default `@/` → `src/`, the convention in
 * this codebase and most Next.js projects). TypeScript/JavaScript `baseUrl` and
 * `paths` follow the same extension/index candidates, with exact patterns and
 * longest-prefix wildcard patterns taking deterministic precedence. Python
 * resolution is module-syntax arithmetic instead — see
 * {@link resolvePySpecifier}.
 */
export function resolveSpecifier(
  importer: string,
  specifier: string,
  files: ReadonlySet<string>,
  opts: ModuleResolutionOptions & { kind?: "js" | "py" } = {},
): string | null {
  const kind = opts.kind ?? "js";
  if (kind === "py") return resolvePySpecifier(importer, specifier, files);

  if (specifier.startsWith(".")) {
    // Relative import — resolve against the importer's directory. A root-level
    // importer has no directory: joining "" with "/" would read as absolute.
    const base = safeJoinRepo(dirOf(importer), specifier);
    if (base === null) return null;
    for (const suffix of CANDIDATE_SUFFIXES.js) {
      const cand = normalizePath(base + suffix);
      if (files.has(cand)) return cand;
    }
    return null;
  }

  /** Try candidates in TypeScript's deterministic target order. */
  const tryBase = (base: string | null): string | null => {
    if (base === null) return null;
    for (const suffix of CANDIDATE_SUFFIXES.js) {
      const cand = normalizePath(base + suffix);
      if (files.has(cand)) return cand;
    }
    return null;
  };

  // Exact paths patterns win. Wildcards are then ordered by longest literal
  // prefix (with a lexical tie-break) so object insertion order cannot change
  // the graph. Targets retain the config's declared order.
  const pathEntries = Object.entries(opts.paths ?? {})
    .filter(([pattern, targets]) => pattern.length > 0 && targets.length > 0)
    .sort(([a], [b]) => {
      const aWild = a.indexOf("*");
      const bWild = b.indexOf("*");
      if (aWild === -1 && bWild !== -1) return -1;
      if (aWild !== -1 && bWild === -1) return 1;
      if (aWild === -1 && bWild === -1) return a.localeCompare(b);
      const prefix = b.slice(0, bWild).length - a.slice(0, aWild).length;
      return prefix || a.localeCompare(b);
    });
  for (const [pattern, targets] of pathEntries) {
    const wildcard = pattern.indexOf("*");
    let substitution: string | null = null;
    if (wildcard === -1) {
      if (specifier === pattern) substitution = "";
    } else {
      // TS `paths` patterns contain at most one `*`; reject malformed patterns
      // instead of resolving an ambiguous replacement.
      if (pattern.indexOf("*", wildcard + 1) !== -1) continue;
      const prefix = pattern.slice(0, wildcard);
      const suffix = pattern.slice(wildcard + 1);
      if (specifier.startsWith(prefix) && specifier.endsWith(suffix)) {
        substitution = specifier.slice(prefix.length, specifier.length - suffix.length);
      }
    }
    if (substitution === null) continue;
    for (const target of targets) {
      const replacement = target.includes("*")
        ? target.replace("*", substitution)
        : target;
      const base =
        opts.baseUrl !== undefined
          ? safeJoinRepo(opts.baseUrl, replacement)
          : safeRepoPath(replacement);
      const resolved = tryBase(base);
      if (resolved) return resolved;
    }
  }

  // `baseUrl` also permits bare imports when no paths pattern matches.
  const fromBaseUrl = opts.baseUrl !== undefined
    ? tryBase(safeJoinRepo(opts.baseUrl, specifier))
    : null;
  if (fromBaseUrl) return fromBaseUrl;

  // Preserve the historical @/ convention as a fallback even when a config
  // supplies paths. Explicit aliases override it by prefix and precedence.
  const aliases = { "@/": "src/", ...(opts.alias ?? {}) };
  const aliasEntries = Object.entries(aliases).sort(
    ([a], [b]) => b.length - a.length || a.localeCompare(b),
  );
  for (const [prefix, target] of aliasEntries) {
    if (!specifier.startsWith(prefix)) continue;
    const base = safeRepoPath(target + specifier.slice(prefix.length));
    const resolved = tryBase(base);
    if (resolved) return resolved;
  }

  return null; // bare specifier → external package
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
        // Every from-import contributes its base module (`M`), which covers
        // attributes exported by M's package initializer, and non-wildcard
        // names contribute a child-module candidate (`M.name`).  The generic
        // resolver stays exact: it must not guess that a missing child is an
        // attribute of the parent, because `from .missing import x` is then a
        // false edge to the current package's __init__.py.
        const mod = node.childForFieldName("module_name");
        if (mod) {
          const names = importedPythonNames(node, mod);
          out.push(mod.text);
          for (const name of names) out.push(joinPythonSpecifier(mod.text, name));
        }
      } else if (node.type === "import_statement") {
        // Plain `import a.b.c` (including a single-segment package).  Whether a
        // name is external is a resolver question: a known `app.py` or
        // `app/__init__.py` in the repo is evidence, while `os`/`json` simply
        // fail resolution against the current file set.
        for (let i = 0; i < node.namedChildCount; i++) {
          const child = node.namedChild(i);
          const dotted =
            child?.type === "dotted_name"
              ? child
              : child?.type === "aliased_import"
                ? child.childForFieldName("name")
                : null;
          if (dotted) out.push(dotted.text);
        }
      }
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
 * `read` loads a file's source; read failures and oversized sources are skipped
 * (a file that can't be admitted contributes no edges), while extractor errors
 * remain visible to the caller. Excluded paths are dropped before anything else.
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
    baseUrl?: string;
    paths?: Record<string, readonly string[]>;
  /** Maximum number of bounded source read/extraction tasks in flight (clamped safely). */
    concurrency?: number;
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
  // Non-relative specifiers resolve the same for every importer, and the
  // Python suffix fallback scans the file set — memoize so a specifier
  // repeated across N files costs one scan, not N.
  const absoluteResolution = new Map<string, string | null>();
  const extraction = new Map<string, SpecifierExtraction>();
  let completed = 0;
  opts.onFileProgress?.({ completed, total: readableNodes.length });
  type Extracted = {
    file: string;
    kind: "js" | "py";
    identity: string | undefined;
    specs: string[];
  };
  const extracted = new Array<Extracted | null>(readableNodes.length).fill(null);
  const parseErrors = new Array<unknown>(readableNodes.length).fill(undefined);
  let cursor = 0;
  const worker = async (): Promise<void> => {
    while (true) {
      const index = cursor++;
      if (index >= readableNodes.length) return;
      const file = readableNodes[index];
      const lang = langForPath(file);
      if (!lang) {
        completed += 1;
        opts.onFileProgress?.({ completed, total: readableNodes.length });
        continue;
      }
      const kind: "js" | "py" = lang === "python" ? "py" : "js";
      const identity = opts.identities?.get(file);
      const prior = identity !== undefined ? opts.memo?.get(file) : undefined;
      let source: string;
      if (
        prior &&
        prior.identity === identity &&
        prior.kind === kind &&
        prior.policy === IMPORT_GRAPH_POLICY_VERSION
      ) {
        extracted[index] = { file, kind, identity, specs: prior.specifiers };
        completed += 1;
        opts.onFileProgress?.({ completed, total: readableNodes.length });
        continue;
      }
      try {
        source = await read(file);
      } catch {
        // Read failures and resource-limit failures are skipped, matching the
        // pre-concurrency adapter policy for unavailable source files.
        completed += 1;
        opts.onFileProgress?.({ completed, total: readableNodes.length });
        continue;
      }
      if (Buffer.byteLength(source, "utf8") > MAX_IMPORT_SOURCE_BYTES) {
        completed += 1;
        opts.onFileProgress?.({ completed, total: readableNodes.length });
        continue;
      }
      try {
        const specs = await extractSpecifiers(source, lang);
        extracted[index] = { file, kind, identity, specs };
      } catch (error) {
        // Preserve parse/extractor failures, but let all workers settle first
        // so callers receive monotonic complete progress and no orphan reads.
        parseErrors[index] = error;
      }
      completed += 1;
      opts.onFileProgress?.({ completed, total: readableNodes.length });
    }
  };
  const width = Math.min(readableNodes.length, boundedConcurrency(opts.concurrency));
  await Promise.all(Array.from({ length: width }, () => worker()));
  const firstParseError = parseErrors.find((error) => error !== undefined);
  if (firstParseError !== undefined) throw firstParseError;

  // Resolve and fold in the original file order.  Reads/parses may finish in
  // any order, but this keeps map insertion and edge output deterministic.
  for (const item of extracted) {
    if (!item) continue;
    const { file, kind, identity, specs } = item;
    if (identity !== undefined) {
      extraction.set(file, {
        identity,
        policy: IMPORT_GRAPH_POLICY_VERSION,
        kind,
        specifiers: specs,
      });
    }
    for (const spec of specs) {
      let to: string | null;
      if (spec.startsWith(".")) {
        to = resolveSpecifier(file, spec, fileSet, {
          alias: opts.alias,
          baseUrl: opts.baseUrl,
          paths: opts.paths,
          kind,
        });
      } else {
        const memoKey = `${kind}\0${spec}`;
        const cached = absoluteResolution.get(memoKey);
        to =
          cached !== undefined
            ? cached
            : resolveSpecifier(file, spec, fileSet, {
                alias: opts.alias,
                baseUrl: opts.baseUrl,
                paths: opts.paths,
                kind,
              });
        if (cached === undefined) absoluteResolution.set(memoKey, to);
      }
      if (!to || to === file) continue;
      const key = `${file}\0${to}`;
      weights.set(key, (weights.get(key) ?? 0) + 1);
    }
  }

  const edges: ImportEdge[] = [];
  for (const [key, weight] of weights) {
    const [from, to] = key.split("\0");
    edges.push({ from, to, weight });
  }
  return { nodes, edges, extraction };
}
