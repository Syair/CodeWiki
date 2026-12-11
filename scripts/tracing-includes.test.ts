import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { PHASE_PRODUCTION_BUILD } from "next/constants";
import config from "../next.config";
import { GRAMMAR_WASM, TREE_SITTER_RUNTIME_WASM, TREE_SITTER_WASM_GLOBS } from "../src/lib/code/grammars.mjs";

const nextConfig = config(PHASE_PRODUCTION_BUILD);

/**
 * The tree-sitter grammar WASM binaries are read with `fs` at runtime, so
 * Next's file tracing cannot discover them; `outputFileTracingIncludes` forces
 * them into the standalone output. A missing route there is a
 * silent failure — the route only breaks once someone runs the published CLI
 * and asks it to resolve a symbol. So re-derive the set of route entry points
 * that reach src/lib/code/treesitter.ts by walking imports, and assert the
 * config's keys still cover all of them.
 */

const repoRoot = path.resolve(import.meta.dirname, "..");
const srcDir = path.join(repoRoot, "src");
const appDir = path.join(srcDir, "app");
const treesitter = path.join(srcDir, "lib", "code", "treesitter.ts");

// Next matches `outputFileTracingIncludes` keys against route paths with its
// own bundled picomatch and these exact options (next/dist/build/
// collect-build-traces). Borrowing that copy keeps this test honest about the
// real semantics — notably `contains`, which is what makes a bare "*" match
// every route — without adding a matcher dependency of our own.
type Matcher = (pattern: string, options: { contains: boolean; dot: boolean }) => (value: string) => boolean;
const picomatch = createRequire(import.meta.url)(
  "next/dist/compiled/picomatch",
) as Matcher;
const matchesRoute = (pattern: string) => picomatch(pattern, { contains: true, dot: true });

const SOURCE_EXTENSIONS = [".ts", ".tsx"];

/**
 * Import specifiers of a module: static `import`/`export … from`, bare
 * `import "…"` side-effect imports, and dynamic `import()`. `import type` /
 * `export type` statements are skipped — they are erased before tracing runs.
 */
function importSpecifiers(code: string): string[] {
  const withoutComments = code
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/[^\n]*/g, "$1");
  const pattern =
    /(?:^|[\s;}])(?:import|export)\s+(?!type\b)(?:[\s\S]*?\sfrom\s*)?["']([^"']+)["']|\bimport\s*\(\s*["']([^"']+)["']\s*\)/g;
  const specifiers = new Set<string>();
  for (const match of withoutComments.matchAll(pattern)) {
    const specifier = match[1] ?? match[2];
    if (specifier) specifiers.add(specifier);
  }
  return [...specifiers];
}

/** Resolve `@/` and relative specifiers to a first-party file; ignore packages. */
function resolveSpecifier(specifier: string, fromFile: string): string | null {
  let base: string;
  if (specifier.startsWith("@/")) base = path.join(srcDir, specifier.slice(2));
  else if (specifier.startsWith(".")) base = path.resolve(path.dirname(fromFile), specifier);
  else return null;

  for (const extension of SOURCE_EXTENSIONS) {
    const candidate = base + extension;
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
  }
  for (const extension of SOURCE_EXTENSIONS) {
    const candidate = path.join(base, `index${extension}`);
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
  }
  return null;
}

/**
 * Shortest known import chain from `file` to treesitter.ts, or null. Cycles are
 * common in this graph (barrel modules), so results are only memoised once the
 * walk that produced them is no longer inside one.
 */
const chainCache = new Map<string, string[] | null>();
function chainToTreesitter(file: string, onStack = new Set<string>()): string[] | null {
  if (path.normalize(file) === path.normalize(treesitter)) return [];
  const cached = chainCache.get(file);
  if (cached !== undefined) return cached;
  if (onStack.has(file)) return null;

  onStack.add(file);
  let chain: string[] | null = null;
  for (const specifier of importSpecifiers(fs.readFileSync(file, "utf8"))) {
    const resolved = resolveSpecifier(specifier, file);
    if (!resolved) continue;
    const rest = chainToTreesitter(resolved, onStack);
    if (rest) {
      chain = [path.relative(repoRoot, resolved).replaceAll(path.sep, "/"), ...rest];
      break;
    }
  }
  onStack.delete(file);
  if (chain || onStack.size === 0) chainCache.set(file, chain);
  return chain;
}

function routeEntryPoints(dir: string, found: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) routeEntryPoints(full, found);
    else if (entry.name === "route.ts" || entry.name === "page.tsx") found.push(full);
  }
  return found;
}

/** App-router route path for an entry file: route groups and `@slots` dropped. */
function routePath(file: string): string {
  const relative = path
    .relative(appDir, file)
    .replaceAll(path.sep, "/")
    .replace(/(?:^|\/)(?:route\.ts|page\.tsx)$/, "");
  const segments = relative
    .split("/")
    .filter((segment) => segment && !/^\(.*\)$/.test(segment) && !segment.startsWith("@"));
  return `/${segments.join("/")}`;
}

const includes = (nextConfig.outputFileTracingIncludes ?? {}) as Record<string, string[]>;

const symbolResolvingRoutes = routeEntryPoints(appDir)
  .sort()
  .flatMap((file) => {
    const chain = chainToTreesitter(file);
    return chain ? [{ route: routePath(file), file, chain }] : [];
  });

describe("outputFileTracingIncludes", () => {
  it("keeps the standalone server at the same depth inside a parent workspace", () => {
    expect(nextConfig.outputFileTracingRoot).toBe(repoRoot);
    expect(nextConfig.turbopack?.root).toBe(repoRoot);
  });

  it("finds route entry points that reach the tree-sitter loader", () => {
    // Guards the walker itself: if a refactor breaks specifier resolution the
    // coverage assertions below would pass vacuously.
    expect(symbolResolvingRoutes.length).toBeGreaterThan(20);
    expect(symbolResolvingRoutes.map((entry) => entry.route)).toContain("/api/drift");
  });

  it("covers every route that resolves symbols with the grammar assets", () => {
    const matchers = Object.keys(includes).map((key) => ({ key, matches: matchesRoute(key) }));
    const uncovered = symbolResolvingRoutes
      .filter(({ route }) => {
        const covered = matchers.filter(({ matches }) => matches(route));
        if (covered.length === 0) return true;
        const forRoute = new Set(covered.flatMap(({ key }) => includes[key]));
        return TREE_SITTER_WASM_GLOBS.some((glob) => !forRoute.has(glob));
      })
      .map(({ route, chain }) => `${route} (via ${chain.slice(0, 3).join(" -> ")})`);

    expect(uncovered, "add these routes to outputFileTracingIncludes in next.config.ts").toEqual(
      [],
    );
  });

  it("ships a file for every binary the tree-sitter loader reads", () => {
    // The manifest the loader and these globs share names real files: a typo
    // there would ship a glob matching nothing and a grammar that never loads.
    const missing = [TREE_SITTER_RUNTIME_WASM, ...Object.values(GRAMMAR_WASM)].filter(
      (wasm) => !fs.existsSync(path.join(repoRoot, "node_modules", wasm)),
    );
    expect(missing).toEqual([]);
  });
});
