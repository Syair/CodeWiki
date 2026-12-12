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
import type { Node } from "web-tree-sitter";
import { sourceFingerprint } from "@/lib/code/hash";
import { indexSymbolsFromTree } from "@/lib/code/symbol-index";
import { langForPath, withTree } from "@/lib/code/treesitter";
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

/** A parser-identified path token and its display text in a source excerpt. */
export type HttpPathLiteral = { start: number; end: number; text: string };

/** A route the checkout serves. */
export type HttpRoute = {
  /** As the reader shows it: `/api/users/:id`. */
  path: string;
  segments: PathSegment[];
  /** Null when the route answers every method (a Next.js API route, Express `all`). */
  method: HttpMethod | null;
  /** A Next App Router file whose exports do not establish any method. */
  methodCoverage?: "unknown";
  framework: RouteFramework;
  /** Relative to the checkout's root, with `/` separators. */
  file: string;
  line: number;
  offset?: number;
  /** Exclusive end of the syntax that establishes this route. */
  endOffset?: number;
  endLine?: number;
  pathLiteral?: HttpPathLiteral;
  excerptLines?: [number, number];
  /** A FastAPI registration is observed at the decorator but belongs to its function. */
  handlerOffset?: number;
};

/** A request the checkout's code makes. */
export type HttpCall = {
  /** Effective path when known. Otherwise this is the written suffix. */
  path: string;
  segments: PathSegment[];
  /** Null when request options can change the method and the scan cannot resolve it. */
  method: HttpMethod | null;
  pathResolution?: "prefix-required" | "unresolved";
  /** The original suffix and client rule needed to resolve a bound base. */
  pendingBase?: { suffix: string; join: RequestPathJoin };
  /** True when the URL names a host: which service it reaches is then a guess. */
  absolute: boolean;
  /** Explicit destination syntax retained by the evidence scan. It says nothing about ownership. */
  destination?: HttpDestination;
  file: string;
  line: number;
  offset?: number;
  /** Exclusive end of the request expression when the syntax scan resolves it. */
  endOffset?: number;
  /** Inclusive end of the request expression when the syntax scan resolves it. */
  endLine?: number;
  pathLiteral?: HttpPathLiteral;
  /** The call as written, trimmed to one line. */
  text: string;
};

export type KnownHttpDestination =
  | { kind: "origin"; value: string }
  | { kind: "configured-base"; value: string };

export type HttpDestination = KnownHttpDestination | { kind: "unresolved" };

export type HttpSurface = { routes: HttpRoute[]; calls: HttpCall[]; truncated: boolean };

export type HttpScanOptions = {
  signal?: AbortSignal;
  scoped?: {
    files: readonly string[];
    truncated: boolean;
    sites: number;
    read: (file: string) => Promise<{ text: string; fingerprint: string } | null>;
  };
  inspectSyntax?: boolean;
  /** Include display coordinates for the bounded Discovery evidence pack. */
  includeExcerptDetails?: boolean;
  /** The digest of the original analyzed bytes, including files with no supported HTTP syntax. */
  onScannedFile?: (file: string, fingerprint: string) => void;
  /** Receives the same bounded text used for detection, before it is discarded. */
  onSource?: (source: {
    file: string; text: string; routes: HttpRoute[]; calls: HttpCall[];
    symbols?: ReturnType<typeof indexSymbolsFromTree>;
  }) => void | Promise<void>;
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

type RequestPathJoin = "append" | "with-base";
type RequestUrl = Pick<HttpCall, "path" | "absolute" | "destination" | "pathResolution" | "pendingBase">;

function requiresPrefix(suffix: string, join: RequestPathJoin = "append") {
  return { pathResolution: "prefix-required" as const, pendingBase: { suffix, join } };
}

function urlPath(literal: string, configuredBases = false): RequestUrl | null {
  const absolute = (configuredBases ? /^https?:\/\/[^/?#]+/i : /^https?:\/\/[^/]+/i).exec(literal);
  if (absolute) {
    const origin = configuredBases && !absolute[0].includes("${") ? originOf(absolute[0]) : undefined;
    const path = literal.slice(absolute[0].length) || "/";
    return {
      path,
      absolute: true,
      ...(configuredBases ? { destination: origin
        ? { kind: "origin", value: origin }
        : { kind: "configured-base", value: absolute[0] } } : {}),
      ...(configuredBases && !origin && (absolute[0].includes("${") ? requiresPrefix(path) : { pathResolution: "unresolved" as const })),
    };
  }
  if (configuredBases) {
    const template = /^\$\{([^{}]+)\}(\/.*)$/.exec(literal);
    if (template) {
      return { path: template[2]!, absolute: false, ...requiresPrefix(template[2]!),
        destination: { kind: "configured-base", value: template[1]!.trim() } };
    }
    const host = /^(\/\/[^/?#]+)(.*)$/.exec(literal);
    if (host) return { path: host[2] || "/", absolute: false, destination: { kind: "configured-base", value: host[1]! } };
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

/** The requests one script file makes with a literal URL. */
export function readCalls(text: string, file: string): HttpCall[] {
  const calls: HttpCall[] = [];
  for (const match of text.matchAll(CLIENT_CALL)) {
    const [whole, , verb] = match;
    const start = match.index!;
    const after = text.slice(start + whole.length, start + whole.length + 240);
    const url = urlPath(match.groups!.literal!);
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
      file,
      line: lineAt(text, start),
      offset: start,
      text: oneLine(text.slice(start, start + whole.length + 1)),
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
    // A method's export ends where its name ends, as the syntax reader's `endOffset` does.
    const entries = methods.length > 0
      ? methods.map((m) => ({ method: m[1] as HttpMethod, index: m.index!, end: m.index! + m[0].length }))
      : [{ method: null, index: 0, end: undefined }];
    for (const { method, index, end } of entries) {
      routes.push({
        path: showPath(segments), segments, method, framework: next.framework, file, line: lineAt(text, index), offset: index,
        ...(end !== undefined && { endOffset: end }),
      });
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
      offset: match.index!,
    });
  }
  return routes;
}

const CLIENTS = new Set(["fetch", "axios", "ky", "got", "ofetch", "$fetch"]);
const EXPRESS_RECEIVERS = new Set(["app", "router", "server", "api", "routes"]);
const EXPRESS_METHODS = new Set(["get", "post", "put", "patch", "delete", "all"]);
const DATA_METHODS = new Set(["post", "put", "patch"]);

function httpMethod(value: string | undefined): HttpMethod | null {
  const upper = value?.toUpperCase();
  return HTTP_METHODS.find((method) => method === upper) ?? null;
}

function literalText(node: Node | undefined | null): string | undefined {
  if (node?.type !== "string" && node?.type !== "template_string") return undefined;
  const text = node.text;
  const quote = text[0];
  if ((quote !== "'" && quote !== '"' && quote !== "`") || quote !== text.at(-1)) return undefined;
  return text.slice(1, -1);
}

function displayPathLiteral(node: Node, written: string, path = written): HttpPathLiteral | undefined {
  const pathname = path.split(/[?#]/u, 1)[0]!;
  if (!/^\/(?!\/)/u.test(pathname) || /[\s\\'"`<>\u0000-\u001f\u007f]|\$\{/u.test(pathname)) return;
  // The pathname belongs in the excerpt. Credentials, origins, query
  // values and template expressions do not inherit that exception.
  const prefix = written.startsWith(path) ? "" : "[destination]";
  const quote = node.text[0]!;
  return { start: node.startIndex, end: node.endIndex, text: quote + prefix + pathname + quote };
}

/** An earlier spread cannot override an explicit property later in the same literal. */
function option(options: Node | undefined, name: string): Node | "unresolved" | null {
  if (!options || options.type === "undefined" || options.type === "null") return null;
  if (options.type !== "object") return "unresolved";
  for (const child of [...options.namedChildren].reverse()) {
    if (child.type === "comment") continue;
    if (child.type === "spread_element") return "unresolved";
    const key = child.childForFieldName("key") ?? child.childForFieldName("name");
    if (key?.type === "computed_property_name") return "unresolved";
    if (child.type === "shorthand_property_identifier" && child.text === name) return child;
    if (key && (literalText(key) ?? key.text) === name) return child.childForFieldName("value") ?? "unresolved";
  }
  return null;
}

type BaseOption = { destination: HttpDestination; literal?: string };

function requestBase(client: string, options: Node | undefined): BaseOption | undefined {
  const optionName = client === "axios" || client === "$fetch" || client === "ofetch"
    ? "baseURL"
    : client === "ky" || client === "got" ? "prefixUrl" : undefined;
  if (!optionName) return undefined;
  const value = option(options, optionName);
  if (value === null) return undefined;
  if (value === "unresolved") return { destination: { kind: "unresolved" } };
  const literal = literalText(value);
  if (literal !== undefined && !literal.includes("${")) {
    return literal ? { destination: { kind: "configured-base", value: literal }, literal } : undefined;
  }
  if (["identifier", "member_expression", "shorthand_property_identifier"].includes(value.type)) {
    return { destination: { kind: "configured-base", value: value.text } };
  }
  return { destination: { kind: "unresolved" } };
}

function literalBasePath(base: string): string | null {
  if (/[?#\\\s]/.test(base)) return null;
  if (/^\/(?!\/)/.test(base)) return base;
  if (!/^https?:\/\//i.test(base)) return null;
  try {
    return new URL(base).pathname;
  } catch {
    return null;
  }
}

/** Resolve the path for a literal base or a binding's root-relative base. */
export function joinRequestPath(base: string, suffix: string, join: RequestPathJoin): string | null {
  const prefix = literalBasePath(base);
  if (prefix === null || !/^\/(?!\/)/.test(prefix) || /[?#\\\s{}]/.test(prefix) || /[\\\s]/.test(suffix)) return null;
  // withBase compares the written URL to the base. combineURLs always appends the suffix.
  const keep = join === "with-base" && (base === "/" || suffix.startsWith(base.replace(/\/+$/, "")));
  const path = keep ? suffix : prefix.replace(/\/+$/, "") + "/" + suffix.replace(/^\/+/, "");
  // Leave URL normalization involving dot segments and backslashes unresolved.
  return !/^\/(?!\/)/.test(path) || /(?:^|\/)(?:\.|%2e){1,2}(?=\/|[?#]|$)/i.test(path) ? null : path;
}

function syntaxUrlPath(literal: string, client: string, options: Node | undefined): RequestUrl | null {
  const written = urlPath(literal, true);
  const base = requestBase(client, options);
  if (written?.absolute || literal.startsWith("//")) {
    const allowAbsolute = option(options, "allowAbsoluteUrls");
    if (written && base && (client === "ky" ||
        ((client === "axios" || client === "got") && allowAbsolute !== null &&
          (allowAbsolute === "unresolved" || allowAbsolute.type !== "true")))) {
      return { ...written, destination: { kind: "unresolved" }, pathResolution: "unresolved", pendingBase: undefined };
    }
    return written;
  }
  if (!base) return written;
  if (written?.pathResolution || ((client === "ky" || client === "got") && literal.startsWith("/"))) {
    return { path: written?.path ?? literal, absolute: false, destination: base.destination, pathResolution: "unresolved" };
  }
  const join = client === "ofetch" || client === "$fetch" ? "with-base" : "append";
  if (base.literal === undefined) {
    return { path: literal, absolute: false, destination: base.destination,
      ...(base.destination.kind === "unresolved" ? { pathResolution: "unresolved" as const } : requiresPrefix(literal, join)) };
  }
  const path = joinRequestPath(base.literal, literal, join);
  return { path: path ?? literal, absolute: false, destination: base.destination,
    ...(path === null && { pathResolution: "unresolved" as const }) };
}

function syntaxCall(
  node: Node, file: string, text: string, client: string, verb: string | undefined, args: readonly Node[],
  includeExcerptDetails: boolean,
): HttpCall | null {
  const first = args[0];
  const literal = literalText(first);
  if (!first || literal === undefined) return null;
  const options = args[client === "axios" && verb && DATA_METHODS.has(verb) ? 2 : 1];
  const url = syntaxUrlPath(literal, client, options);
  if (!url) return null;
  const methodOption = verb ? null : option(options, "method");
  const method = verb ? httpMethod(verb) : methodOption === null ? "GET" :
    methodOption === "unresolved" ? null : httpMethod(literalText(methodOption));
  const segments = parsePath(url.path);
  const pathLiteral = includeExcerptDetails ? displayPathLiteral(first, literal, urlPath(literal, true)?.path) : undefined;
  return {
    ...url, path: showPath(segments), segments, method, file,
    line: node.startPosition.row + 1, endLine: node.endPosition.row + 1, offset: node.startIndex, endOffset: node.endIndex,
    ...(pathLiteral && { pathLiteral }),
    text: oneLine(text.slice(node.startIndex, first.endIndex + 1)),
  };
}

function expressRoute(node: Node, file: string, name: string, first: Node | undefined, includeExcerptDetails: boolean): HttpRoute | null {
  const path = literalText(first);
  if (!first || !path?.startsWith("/") || !EXPRESS_METHODS.has(name)) return null;
  const segments = parsePath(path);
  const pathLiteral = includeExcerptDetails ? displayPathLiteral(first, path) : undefined;
  // The method and path establish the registration. The remaining call
  // supplies context when its inline handler fits the Reference excerpt.
  return { path: showPath(segments), segments, method: httpMethod(name), framework: "express", file,
    line: node.startPosition.row + 1, endLine: node.endPosition.row + 1, offset: node.startIndex, endOffset: first.endIndex,
    ...(pathLiteral && { pathLiteral }) };
}

function fastApiRoute(decorator: Node, file: string, includeExcerptDetails: boolean): HttpRoute | null {
  const call = decorator.namedChild(0);
  const attribute = call?.childForFieldName("function");
  if (call?.type !== "call" || attribute?.type !== "attribute" || decorator.hasError) return null;
  const method = httpMethod(attribute.childForFieldName("attribute")?.text);
  const first = call.childForFieldName("arguments")?.namedChild(0);
  const path = literalText(first);
  const handler = decorator.parent?.childForFieldName("definition");
  if (!first || !method || !path?.startsWith("/") || handler?.type !== "function_definition") return null;
  const segments = parsePath(path);
  const pathLiteral = includeExcerptDetails ? displayPathLiteral(first, path) : undefined;
  const line = decorator.startPosition.row + 1;
  const endLine = decorator.endPosition.row + 1;
  return { path: showPath(segments), segments, method, framework: "fastapi", file,
    line, endLine,
    offset: decorator.startIndex, endOffset: decorator.endIndex, handlerOffset: handler.startIndex,
    ...(includeExcerptDetails && { excerptLines: [line, endLine] }),
    ...(pathLiteral && { pathLiteral }) };
}

function nextMethodNodes(root: Node): { method: HttpMethod; node: Node }[] {
  const methods: { method: HttpMethod; node: Node }[] = [];
  for (const statement of root.namedChildren) {
    if (statement.type !== "export_statement" || statement.hasError ||
        statement.children.some((child) => child.type === "type" || child.type === "default")) continue;
    const declaration = statement.childForFieldName("declaration");
    const variables = declaration?.namedChildren.filter((node) => node.type === "variable_declarator") ?? [];
    const exports = statement.namedChildren.find((node) => node.type === "export_clause")?.namedChildren ?? [];
    for (const node of [...(declaration ? [declaration] : []), ...variables, ...exports]) {
      if (node.children.some((child) => child.type === "type")) continue;
      const name = node.childForFieldName("alias") ?? node.childForFieldName("name");
      const method = HTTP_METHODS.find((method) => method === name?.text);
      if (method) methods.push({ method, node });
    }
  }
  return methods;
}

function readSyntaxSurface(root: Node, text: string, file: string, options: HttpScanOptions) {
  const calls: HttpCall[] = [];
  const routes: HttpRoute[] = [];
  const python = extname(file) === PYTHON;
  const includeExcerptDetails = options.includeExcerptDetails ?? false;
  const next = python ? null : nextRoute(file);
  if (next) {
    const segments = parsePath(next.dirs.filter((dir) => !/^\(.*\)$/.test(dir) && !dir.startsWith("@")).join("/"));
    const path = showPath(segments);
    const methods = next.framework === "next-app" ? nextMethodNodes(root) : [];
    for (const { method, node } of methods) {
      const name = node.childForFieldName("alias") ?? node.childForFieldName("name") ?? node;
      // The export name establishes the method. Its whole handler body is
      // not part of the route declaration being cited.
      routes.push({ path, segments, method, framework: next.framework, file,
        offset: node.startIndex, endOffset: name.endIndex,
        line: node.startPosition.row + 1, endLine: name.endPosition.row + 1 });
    }
    if (methods.length === 0) routes.push({ path, segments, method: null, framework: next.framework, file,
      offset: 0, endOffset: text.split("\n", 1)[0]!.length, line: 1, endLine: 1,
      ...(next.framework === "next-app" && { methodCoverage: "unknown" as const }) });
  }
  const stack = [root];
  while (stack.length) {
    const node = stack.pop()!;
    if (python && node.type === "decorator") {
      const route = fastApiRoute(node, file, includeExcerptDetails);
      if (route) routes.push(route);
    }
    if (!python && node.type === "call_expression" && !node.hasError) {
      const fn = node.childForFieldName("function");
      const receiver = fn?.type === "member_expression" ? fn.childForFieldName("object")?.text : undefined;
      const verb = receiver ? fn?.childForFieldName("property")?.text : undefined;
      const client = verb ? receiver : fn?.type === "identifier" ? fn.text : undefined;
      const args = node.childForFieldName("arguments")?.namedChildren.filter((child) => child.type !== "comment") ?? [];
      if (verb === "fetch" && (receiver === "window" || receiver === "globalThis")) {
        const call = syntaxCall(node, file, text, "fetch", undefined, args, includeExcerptDetails);
        if (call) calls.push(call);
      } else if (client && CLIENTS.has(client) && (!verb || (verb === verb.toLowerCase() && httpMethod(verb)))) {
        const call = syntaxCall(node, file, text, client, verb, args, includeExcerptDetails);
        if (call) calls.push(call);
      }
      if (!next && receiver && verb && EXPRESS_RECEIVERS.has(receiver)) {
        const route = expressRoute(node, file, verb, args[0], includeExcerptDetails);
        if (route) routes.push(route);
      }
    }
    for (let i = node.namedChildCount - 1; i >= 0; i--) {
      const child = node.namedChild(i);
      if (child) stack.push(child);
    }
  }
  return { file, text, calls, routes, symbols: options.onSource && (calls.length || routes.length) ? indexSymbolsFromTree(root) : undefined };
}

const POSSIBLE_SCRIPT_HTTP = /\b(?:fetch|axios|ky|got|ofetch|app|router|server|api|routes)\b/;

export const isHttpDirectory = (name: string): boolean => !SKIPPED_DIRS.has(name) && !name.startsWith(".");
export const isHttpSourceFile = (name: string): boolean =>
  (SCRIPT.has(extname(name)) || extname(name) === PYTHON) && !name.endsWith(".d.ts") && !/\.(test|spec)\.\w+$/.test(name);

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
        if (isHttpDirectory(entry.name)) await walk(join(dir, entry.name), depth + 1);
      } else if (entry.isFile() && isHttpSourceFile(entry.name)) {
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

type SourceText = { text: string; fingerprint: string };

async function readBoundedFile(path: string, buffer: Buffer, { signal, onScannedFile }: HttpScanOptions): Promise<SourceText | null> {
  try {
    const handle = await open(path, "r");
    try {
      if ((await handle.stat()).size > SCAN_LIMITS.bytes) return null;
      let size = 0;
      while (size < buffer.length) {
        signal?.throwIfAborted();
        const { bytesRead } = await handle.read(buffer, size, buffer.length - size, size);
        if (bytesRead === 0) break;
        size += bytesRead;
      }
      if (size > SCAN_LIMITS.bytes) return null;
      const bytes = buffer.subarray(0, size);
      return { text: bytes.toString("utf8"), fingerprint: onScannedFile ? sourceFingerprint(bytes) : "" };
    } finally {
      await handle.close();
    }
  } catch {
    signal?.throwIfAborted();
    return null;
  }
}

/**
 * Overlap disk waits for the two diagrams only. Own one buffer per open
 * file and consume each batch in directory order, before reusing the
 * buffers. Discovery and impact keep their sequential, cancellable reads.
 */
async function* sourceTexts(root: string, files: readonly string[], options: HttpScanOptions) {
  const { signal, scoped } = options;
  if (scoped) {
    for (const file of files) {
      signal?.throwIfAborted();
      yield { file, source: await scoped.read(file) };
    }
    return;
  }
  // At most eight handles and 3.2 MB of read buffers per checkout.
  const width = options.inspectSyntax || signal || options.onSource ? 1 : 8;
  const buffers = Array.from({ length: Math.min(width, files.length) }, () => Buffer.allocUnsafe(SCAN_LIMITS.bytes + 1));
  for (let i = 0; i < files.length; i += width) {
    signal?.throwIfAborted();
    const batch = files.slice(i, i + width);
    const sources = await Promise.all(batch.map((path, slot) => readBoundedFile(path, buffers[slot]!, options)));
    for (const [slot, path] of batch.entries()) {
      yield { file: manifestLabel(root, path), source: sources[slot] };
    }
  }
}

/** The routes and requests in the readable part of a checkout. Cancellation rejects the scan. */
export async function readHttpSurface(root: string, options: HttpScanOptions = {}): Promise<HttpSurface> {
  const { signal, onScannedFile, onSource, inspectSyntax, scoped } = options;
  const found = scoped ?? await sourceFiles(root, signal);
  let truncated = found.truncated;
  const routes: HttpRoute[] = [];
  const calls: HttpCall[] = [];
  for await (const { file, source } of sourceTexts(root, found.files, options)) {
    signal?.throwIfAborted();
    if (!source) {
      truncated = true;
      continue;
    }
    const { text, fingerprint } = source;
    // Files without any supported HTTP syntax do not need to load a grammar.
    if (inspectSyntax && (extname(file) === PYTHON
      ? !text.includes("@")
      : !nextRoute(file) && !POSSIBLE_SCRIPT_HTTP.test(text))) {
      onScannedFile?.(file, fingerprint);
      continue;
    }
    const lang = inspectSyntax ? langForPath(file) : null;
    const scan = inspectSyntax
      ? lang && await withTree(text, lang, (tree) => readSyntaxSurface(tree, text, file, options)).catch(() => null)
      : { file, text, routes: readRoutes(text, file), calls: SCRIPT.has(extname(file)) ? readCalls(text, file) : [] };
    if (!scan) {
      truncated = true;
      continue;
    }
    if (scoped && routes.length + calls.length + scan.routes.length + scan.calls.length > scoped.sites) {
      truncated = true;
      continue;
    }
    onScannedFile?.(file, fingerprint);
    for (const route of scan.routes) routes.push(route);
    for (const call of scan.calls) calls.push(call);
    if (scan.routes.length || scan.calls.length) await onSource?.(scan);
  }
  signal?.throwIfAborted();
  return { routes, calls, truncated };
}

/**
 * One file's text read both ways: the text reader's routes and requests, as
 * the Workspace map's API calls are read, and the syntax reader's, as the
 * relationship scan reads them (excerpt details included), with the symbols
 * the relationship evidence anchors a site to. Each site carries its exact
 * offset in `text`, so the two readings can be matched site by site.
 */
export type SourceSurface = {
  text: string;
  /** The text reader's, as `readHttpSurface` without syntax reads the file. */
  legacy: { routes: HttpRoute[]; calls: HttpCall[] };
  routes: HttpRoute[];
  calls: HttpCall[];
  symbols: ReturnType<typeof indexSymbolsFromTree>;
};

/**
 * `text`, the bytes another reader already holds of `file`, read both ways;
 * null when it is over the scan's size bound or has no grammar. Reads no
 * file itself: the caller decides which snapshot is read.
 */
export async function readSourceSurface(file: string, text: string): Promise<SourceSurface | null> {
  const lang = langForPath(file);
  if (!lang || Buffer.byteLength(text, "utf8") > SCAN_LIMITS.bytes) return null;
  const legacy = { routes: readRoutes(text, file), calls: SCRIPT.has(extname(file)) ? readCalls(text, file) : [] };
  return withTree(text, lang, (tree) => {
    const { routes, calls } = readSyntaxSurface(tree, text, file, { includeExcerptDetails: true });
    return { text, legacy, routes, calls, symbols: indexSymbolsFromTree(tree) };
  }).catch(() => null);
}
