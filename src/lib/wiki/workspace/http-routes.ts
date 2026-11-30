/**
 * The HTTP routes one checkout serves and the HTTP requests its code makes,
 * read off its source text without running it. The reader behind the
 * **API call** between two **Workspace** members (`api-calls.ts`).
 *
 * Only what the source spells out literally is read:
 *
 * - Routes: Next.js route handlers (`app/**\/route.ts`, the exported method
 *   functions) and API routes (`pages/api/**`), Express (`app.get("/path"`,
 *   `router.post(…)`) and FastAPI (`@app.get("/path")`, `@router.post(…)`).
 *   A prefix a router is mounted under elsewhere (`app.use("/v1", router)`,
 *   `APIRouter(prefix=…)`) is not followed.
 * - Requests: `fetch`, `axios`, `ky`, `got`, `ofetch` and `$fetch` called with
 *   a string or template literal. A URL built from configuration, or a call
 *   through a generated client, is not seen.
 *
 * A path is kept as its segments; a segment the source leaves to run time
 * (`[id]`, `{id}`, `:id`, `${id}`) is a placeholder, `*` for the rest of the
 * path. Bounded per checkout ({@link SCAN_LIMITS}): the reader says when it
 * stopped early rather than reading a whole monorepo.
 */

import { readdir, readFile, stat } from "node:fs/promises";
import { extname, join } from "node:path";
import { manifestLabel } from "./npm-manifests";

export const HTTP_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"] as const;
export type HttpMethod = (typeof HTTP_METHODS)[number];

/** One path segment: literal text, a placeholder for one segment, or the rest of the path. */
export type PathSegment =
  | { kind: "literal"; text: string }
  /** `name` is what the source calls the placeholder, when it names it plainly. */
  | { kind: "param"; name?: string }
  | { kind: "rest" };

export type RouteFramework = "next-app" | "next-pages" | "express" | "fastapi";

/** A route the checkout serves. */
export type HttpRoute = {
  /** As the reader shows it: `/api/users/:id`. */
  path: string;
  segments: PathSegment[];
  /** Null when the route answers every method (a Next.js API route, Express `all`). */
  method: HttpMethod | null;
  framework: RouteFramework;
  /** Relative to the checkout's root, with `/` separators. */
  file: string;
  line: number;
};

/** A request the checkout's code makes. */
export type HttpCall = {
  path: string;
  segments: PathSegment[];
  method: HttpMethod;
  /** True when the URL names a host: which service it reaches is then a guess. */
  absolute: boolean;
  file: string;
  line: number;
  /** The call as written, trimmed to one line. */
  text: string;
};

export type HttpSurface = { routes: HttpRoute[]; calls: HttpCall[]; truncated: boolean };

export const SCAN_LIMITS = { files: 4000, bytes: 400_000, depth: 12 } as const;

const SKIPPED_DIRS = new Set([
  "node_modules",
  ".git",
  ".next",
  ".nuxt",
  ".svelte-kit",
  "dist",
  "build",
  "out",
  "coverage",
  ".codewiki",
  "__pycache__",
  ".venv",
  "venv",
  ".turbo",
]);
const SCRIPT = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"]);
const PYTHON = ".py";

/** The path as the reader shows it. */
export function showPath(segments: readonly PathSegment[]): string {
  if (segments.length === 0) return "/";
  return segments
    .map((segment) =>
      segment.kind === "literal" ? `/${segment.text}` : segment.kind === "param" ? `/:${segment.name ?? "param"}` : "/*",
    )
    .join("");
}

/**
 * A URL path's segments. `${…}` in a template literal, `{name}`, `:name` and
 * `[name]` are placeholders; `[...name]` and `[[...name]]` are the rest. A
 * query or a fragment is dropped.
 */
export function parsePath(raw: string): PathSegment[] {
  const path = raw.replace(/[?#].*$/, "");
  return path
    .split("/")
    .filter((part) => part !== "")
    .map((part): PathSegment => {
      if (/^\[\[?\.\.\./.test(part) || part === "*") return { kind: "rest" };
      if (/\$\{/.test(part) || /^\{.+\}$/.test(part) || /^:/.test(part) || /^\[.+\]$/.test(part)) {
        const name = /^(?:\$\{|\{|:|\[)\s*([A-Za-z_$][\w$]*)\s*[}\]]?$/.exec(part)?.[1];
        return name ? { kind: "param", name } : { kind: "param" };
      }
      return { kind: "literal", text: part };
    });
}

/** The URL a literal names, as a path, or null for one that is no HTTP path. */
function urlPath(literal: string): { path: string; absolute: boolean } | null {
  const absolute = /^https?:\/\/[^/]+/i.exec(literal);
  if (absolute) return { path: literal.slice(absolute[0].length) || "/", absolute: true };
  // A template literal that starts with an expression (`${base}/users`) names a base the source does not show.
  return literal.startsWith("/") ? { path: literal, absolute: false } : null;
}

function lineAt(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i++) if (text.charCodeAt(i) === 10) line++;
  return line;
}

function oneLine(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > 120 ? `${flat.slice(0, 119)}…` : flat;
}

/** A string or template literal on one line, its words in the `literal` group. */
const STRING = String.raw`(?<quote>['"\x60])(?<literal>(?:(?!\k<quote>)[^\\\n]|\\.)*)\k<quote>`;
const CLIENT_CALL = new RegExp(
  String.raw`\b(fetch|axios|ky|got|ofetch|\$fetch)(?:\.(get|post|put|patch|delete|head|options))?\s*\(\s*` + STRING,
  "g",
);

/** The requests one script file makes with a literal URL. */
export function readCalls(text: string, file: string): HttpCall[] {
  const calls: HttpCall[] = [];
  for (const match of text.matchAll(CLIENT_CALL)) {
    const [whole, , verb] = match;
    const url = urlPath(match.groups!.literal!);
    if (!url) continue;
    let method: HttpMethod = verb ? (verb.toUpperCase() as HttpMethod) : "GET";
    if (!verb) {
      // `fetch(url, { method: "POST" })`: the init object follows the URL.
      const after = text.slice(match.index! + whole.length, match.index! + whole.length + 240);
      const named = /^\s*,\s*\{[^}]*?\bmethod\s*:\s*['"\x60](\w+)['"\x60]/i.exec(after);
      if (named && (HTTP_METHODS as readonly string[]).includes(named[1]!.toUpperCase())) {
        method = named[1]!.toUpperCase() as HttpMethod;
      }
    }
    const segments = parsePath(url.path);
    calls.push({
      path: showPath(segments),
      segments,
      method,
      absolute: url.absolute,
      file,
      line: lineAt(text, match.index!),
      text: oneLine(text.slice(match.index!, match.index! + whole.length + 1)),
    });
  }
  return calls;
}

const EXPRESS_ROUTE = new RegExp(String.raw`\b(?:app|router|server|api|routes)\.(get|post|put|patch|delete|all)\s*\(\s*` + STRING, "g");
const FASTAPI_ROUTE = new RegExp(String.raw`@\w+\.(get|post|put|patch|delete|head|options)\s*\(\s*` + STRING, "g");
const NEXT_METHOD = /export\s+(?:async\s+)?(?:function\s+|const\s+)(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b/g;

/** The route a Next.js file serves by where it sits, or null for a file that serves none. */
function nextRoute(file: string): { framework: RouteFramework; dirs: string[] } | null {
  const parts = file.split("/");
  const name = parts.at(-1)!;
  const appAt = parts.lastIndexOf("app");
  if (/^route\.(t|j)sx?$|^route\.m(t|j)s$/.test(name) && appAt >= 0 && (appAt === 0 || parts[appAt - 1] === "src")) {
    return { framework: "next-app", dirs: parts.slice(appAt + 1, -1) };
  }
  const pagesAt = parts.lastIndexOf("pages");
  if (pagesAt >= 0 && parts[pagesAt + 1] === "api" && (pagesAt === 0 || parts[pagesAt - 1] === "src")) {
    const stem = name.replace(/\.(t|j)sx?$/, "");
    return { framework: "next-pages", dirs: [...parts.slice(pagesAt + 1, -1), ...(stem === "index" ? [] : [stem])] };
  }
  return null;
}

/** The routes one source file serves. */
export function readRoutes(text: string, file: string): HttpRoute[] {
  const routes: HttpRoute[] = [];
  const next = SCRIPT.has(extname(file)) ? nextRoute(file) : null;
  if (next) {
    // Route groups `(group)` and parallel slots `@slot` are no part of the URL.
    const segments = parsePath(next.dirs.filter((dir) => !/^\(.*\)$/.test(dir) && !dir.startsWith("@")).join("/"));
    const methods = next.framework === "next-app" ? [...text.matchAll(NEXT_METHOD)] : [];
    const entries = methods.length > 0 ? methods.map((m) => ({ method: m[1] as HttpMethod, index: m.index! })) : [{ method: null, index: 0 }];
    for (const { method, index } of entries) {
      routes.push({ path: showPath(segments), segments, method, framework: next.framework, file, line: lineAt(text, index) });
    }
    return routes;
  }
  const pattern = extname(file) === PYTHON ? FASTAPI_ROUTE : SCRIPT.has(extname(file)) ? EXPRESS_ROUTE : null;
  if (!pattern) return routes;
  for (const match of text.matchAll(pattern)) {
    const verb = match[1]!;
    const literal = match.groups!.literal!;
    if (!literal.startsWith("/")) continue;
    const segments = parsePath(literal);
    routes.push({
      path: showPath(segments),
      segments,
      method: verb === "all" ? null : (verb.toUpperCase() as HttpMethod),
      framework: extname(file) === PYTHON ? "fastapi" : "express",
      file,
      line: lineAt(text, match.index!),
    });
  }
  return routes;
}

/** Every source file under `root` the reader looks at, in a stable order, within {@link SCAN_LIMITS}. */
async function sourceFiles(root: string): Promise<{ files: string[]; truncated: boolean }> {
  const files: string[] = [];
  let truncated = false;
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (truncated) return;
    if (depth > SCAN_LIMITS.depth) {
      truncated = true;
      return;
    }
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRS.has(entry.name) && !entry.name.startsWith(".")) await walk(join(dir, entry.name), depth + 1);
      } else if (entry.isFile() && (SCRIPT.has(extname(entry.name)) || extname(entry.name) === PYTHON)) {
        if (entry.name.endsWith(".d.ts") || /\.(test|spec)\.\w+$/.test(entry.name)) continue;
        if (files.length >= SCAN_LIMITS.files) {
          truncated = true;
          return;
        }
        files.push(join(dir, entry.name));
      }
      if (truncated) return;
    }
  };
  await walk(root, 0);
  return { files, truncated };
}

/** The routes the checkout at `root` serves and the requests it makes. Never throws. */
export async function readHttpSurface(root: string): Promise<HttpSurface> {
  const { files, truncated } = await sourceFiles(root);
  const routes: HttpRoute[] = [];
  const calls: HttpCall[] = [];
  for (const path of files) {
    let text: string;
    try {
      if ((await stat(path)).size > SCAN_LIMITS.bytes) continue;
      text = await readFile(path, "utf8");
    } catch {
      continue;
    }
    const file = manifestLabel(root, path);
    routes.push(...readRoutes(text, file));
    if (SCRIPT.has(extname(path))) calls.push(...readCalls(text, file));
  }
  return { routes, calls, truncated };
}
