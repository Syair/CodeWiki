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
 *   a string or template literal. The relationship scan can also retain a
 *   visible base expression or direct client option. Imported configuration
 *   and calls through generated clients are outside the scan.
 *
 * A path is kept as its segments; a segment the source leaves to run time
 * (`[id]`, `{id}`, `:id`, `${id}`) is a placeholder, `*` for the rest of the
 * path. Bounded per checkout ({@link SCAN_LIMITS}): the reader says when it
 * stopped early rather than reading a whole monorepo.
 */

import { open, readdir } from "node:fs/promises";
import { extname, join } from "node:path";
import { manifestLabel } from "./npm-manifests";

export const HTTP_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"] as const;
export type HttpMethod = (typeof HTTP_METHODS)[number];

/** One path segment: literal text, a placeholder for one segment, or the rest of the path. */
export type PathSegment =
  | { kind: "literal"; text: string }
  /** `name` is what the source calls the placeholder, when it names it plainly. */
  | { kind: "param"; name?: string }
  | { kind: "rest"; required?: true };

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
  /** Explicit destination syntax retained by the evidence scan. It says nothing about ownership. */
  destination?: HttpDestination;
  file: string;
  line: number;
  /** The call as written, trimmed to one line. */
  text: string;
};

export type HttpDestination =
  | { kind: "origin"; value: string }
  | { kind: "configured-base"; value: string };

export type HttpSurface = { routes: HttpRoute[]; calls: HttpCall[]; truncated: boolean };

export type HttpScanOptions = {
  signal?: AbortSignal;
  configuredBases?: boolean;
  /** Receives the same bounded text used for detection, before it is discarded. */
  onSource?: (source: { file: string; text: string; routes: HttpRoute[]; calls: HttpCall[] }) => void | Promise<void>;
};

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
      if (/^\[\.\.\./.test(part)) return { kind: "rest", required: true };
      if (/^\[\[\.\.\./.test(part) || part === "*") return { kind: "rest" };
      if (/\$\{/.test(part) || /^\{.+\}$/.test(part) || /^:/.test(part) || /^\[.+\]$/.test(part)) {
        const name = /^(?:\$\{|\{|:|\[)\s*([A-Za-z_$][\w$]*)\s*[}\]]?$/.exec(part)?.[1];
        return name ? { kind: "param", name } : { kind: "param" };
      }
      return { kind: "literal", text: part };
    });
}

/** The URL a literal names, as a path, or null for one that is no HTTP path. */
function originOf(url: string): string | undefined {
  try {
    return new URL(url).origin;
  } catch {
    return undefined;
  }
}

function urlPath(literal: string, configuredBases: boolean, optionBase: string | undefined): Pick<HttpCall, "path" | "absolute" | "destination"> | null {
  const absolute = (configuredBases ? /^https?:\/\/[^/?#]+/i : /^https?:\/\/[^/]+/i).exec(literal);
  if (absolute) {
    const origin = configuredBases && !absolute[0].includes("${") ? originOf(absolute[0]) : undefined;
    return {
      path: literal.slice(absolute[0].length) || "/",
      absolute: true,
      ...(configuredBases ? { destination: origin
        ? { kind: "origin", value: origin }
        : { kind: "configured-base", value: absolute[0] } } : {}),
    };
  }
  if (configuredBases) {
    // The base's value and any path prefix it supplies are outside this literal scan.
    const template = /^\$\{([^{}]+)\}(\/.*)$/.exec(literal);
    if (template) {
      return { path: template[2]!, absolute: false, destination: { kind: "configured-base", value: template[1]!.trim() } };
    }
    const host = /^(\/\/[^/?#]+)(.*)$/.exec(literal);
    const base = host?.[1] ?? optionBase;
    if (base) return { path: host ? host[2] || "/" : literal, absolute: false, destination: { kind: "configured-base", value: base } };
  }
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

/** Read a plain base option from a direct URL call. The option is a source label, not evaluated configuration. */
function configuredBase(client: string, verb: string | undefined, after: string): string | undefined {
  const baseUrl = client === "$fetch" || client === "ofetch" ||
    (client === "axios" && /^(get|head|delete|options)$/.test(verb ?? ""));
  const prefixUrl = client === "ky" || client === "got";
  if (!baseUrl && !prefixUrl) return undefined;
  const option = /^\s*,\s*\{\s*(?:method\s*:\s*["'][\w]+["']\s*,\s*)?(baseURL|prefixUrl)\s*:\s*(['"])([^'"\r\n]+)\2/.exec(after) ??
    /^\s*,\s*\{\s*(?:method\s*:\s*["'][\w]+["']\s*,\s*)?(baseURL|prefixUrl)\s*:\s*([\w$.]+)\s*[,}]/.exec(after);
  if (!option || (option[1] === "baseURL" ? !baseUrl : !prefixUrl)) return undefined;
  return option[3] ?? option[2];
}

/** The requests one script file makes with a literal URL. */
export function readCalls(text: string, file: string, configuredBases = false): HttpCall[] {
  const calls: HttpCall[] = [];
  for (const match of text.matchAll(CLIENT_CALL)) {
    const [whole, name, verb] = match;
    const start = match.index!;
    const after = text.slice(start + whole.length, start + whole.length + 240);
    const client = name === "fetch" && text[start - 1] === "$" ? "$fetch" : name!;
    const optionBase = configuredBases ? configuredBase(client, verb, after) : undefined;
    const url = urlPath(match.groups!.literal!, configuredBases, optionBase);
    if (!url) continue;
    let method: HttpMethod = verb ? (verb.toUpperCase() as HttpMethod) : "GET";
    if (!verb) {
      // `fetch(url, { method: "POST" })`: the init object follows the URL.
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
      ...(url.destination ? { destination: url.destination } : {}),
      file,
      line: lineAt(text, start),
      text: oneLine(text.slice(configuredBases && client === "$fetch" && name === "fetch" ? start - 1 : start, start + whole.length + 1)),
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
async function sourceFiles(root: string, signal?: AbortSignal): Promise<{ files: string[]; truncated: boolean }> {
  const files: string[] = [];
  let truncated = false;
  let stopped = false;
  const walk = async (dir: string, depth: number): Promise<void> => {
    signal?.throwIfAborted();
    if (stopped) return;
    if (depth > SCAN_LIMITS.depth) {
      truncated = true;
      stopped = true;
      return;
    }
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      truncated = true;
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      signal?.throwIfAborted();
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRS.has(entry.name) && !entry.name.startsWith(".")) await walk(join(dir, entry.name), depth + 1);
      } else if (entry.isFile() && (SCRIPT.has(extname(entry.name)) || extname(entry.name) === PYTHON)) {
        if (entry.name.endsWith(".d.ts") || /\.(test|spec)\.\w+$/.test(entry.name)) continue;
        if (files.length >= SCAN_LIMITS.files) {
          truncated = true;
          stopped = true;
          return;
        }
        files.push(join(dir, entry.name));
      }
      if (stopped) return;
    }
  };
  await walk(root, 0);
  return { files, truncated };
}

/** The routes and requests in the readable part of a checkout. Cancellation rejects the scan. */
export async function readHttpSurface(root: string, options: HttpScanOptions = {}): Promise<HttpSurface> {
  const { signal, onSource, configuredBases } = options;
  const found = await sourceFiles(root, signal);
  let truncated = found.truncated;
  const routes: HttpRoute[] = [];
  const calls: HttpCall[] = [];
  const buffer = Buffer.allocUnsafe(SCAN_LIMITS.bytes + 1);
  for (const path of found.files) {
    signal?.throwIfAborted();
    let text: string;
    try {
      const handle = await open(path, "r");
      try {
        if ((await handle.stat()).size > SCAN_LIMITS.bytes) {
          truncated = true;
          continue;
        }
        let size = 0;
        while (size < buffer.length) {
          signal?.throwIfAborted();
          const { bytesRead } = await handle.read(buffer, size, buffer.length - size, size);
          if (bytesRead === 0) break;
          size += bytesRead;
        }
        if (size > SCAN_LIMITS.bytes) {
          truncated = true;
          continue;
        }
        text = buffer.toString("utf8", 0, size);
      } finally {
        await handle.close();
      }
    } catch {
      signal?.throwIfAborted();
      truncated = true;
      continue;
    }
    const file = manifestLabel(root, path);
    const fileRoutes = readRoutes(text, file);
    const fileCalls = SCRIPT.has(extname(path)) ? readCalls(text, file, configuredBases) : [];
    for (const route of fileRoutes) routes.push(route);
    for (const call of fileCalls) calls.push(call);
    if (fileRoutes.length || fileCalls.length) await onSource?.({ file, text, routes: fileRoutes, calls: fileCalls });
  }
  signal?.throwIfAborted();
  return { routes, calls, truncated };
}
