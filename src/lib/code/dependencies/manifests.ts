/**
 * The packages a dependency manifest declares, with the line each sits on.
 *
 * Three manifests are read: `package.json`, `pyproject.toml` and `Cargo.toml`.
 * Each already has an extension the Source window opens, so a declaration can
 * be cited by line with no change to the file universe.
 *
 * The TOML reader is deliberately not a TOML parser. It needs table headers,
 * the keys of dependency tables and the strings of dependency arrays, and it
 * needs the line of each — which a parsed document no longer has. Anything
 * else in the file is skipped, so an unusual construct loses a declaration; it
 * never invents one.
 */

import { basename } from "node:path/posix";
import type { Ecosystem } from "./known-dependencies";

export type ManifestKind = "package.json" | "pyproject.toml" | "Cargo.toml";

export type DeclaredPackage = {
  ecosystem: Extract<Ecosystem, "npm" | "pypi" | "cargo">;
  name: string;
  /** 1-based line of the declaration. */
  line: number;
  /** Declared for development, tests or the build only. */
  dev: boolean;
};

export type Manifest = {
  declared: DeclaredPackage[];
  /** The package the manifest itself names: an import of it is the repository's own code. */
  self?: string;
};

export function manifestKind(path: string): ManifestKind | null {
  const name = basename(path);
  return name === "package.json" || name === "pyproject.toml" || name === "Cargo.toml"
    ? name
    : null;
}

export function parseManifest(kind: ManifestKind, source: string): Manifest {
  if (kind === "package.json") return parsePackageJson(source);
  return kind === "pyproject.toml" ? parsePyproject(source) : parseCargo(source);
}

/* ------------------------------------------------------------------------ */
/* package.json                                                              */
/* ------------------------------------------------------------------------ */

const NPM_SECTIONS: readonly [section: string, dev: boolean][] = [
  ["dependencies", false],
  ["optionalDependencies", false],
  ["peerDependencies", false],
  ["devDependencies", true],
];

/** A version range that points at the repository's own files, not the registry. */
const LOCAL_RANGE = /^(workspace|file|link|portal):/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** The line of `"key":` at or after `from`; the first line when it is not found. */
function lineOfJsonKey(source: string, key: string, from: number): number {
  const pattern = new RegExp(`"${escapeRegExp(key)}"\\s*:`, "g");
  pattern.lastIndex = Math.max(from, 0);
  const found = pattern.exec(source);
  if (!found) return 1;
  let line = 1;
  for (let i = 0; i < found.index; i++) if (source.charCodeAt(i) === 10) line++;
  return line;
}

function parsePackageJson(source: string): Manifest {
  let json: unknown;
  try {
    json = JSON.parse(source);
  } catch {
    return { declared: [] };
  }
  if (!isRecord(json)) return { declared: [] };
  const declared: DeclaredPackage[] = [];
  for (const [section, dev] of NPM_SECTIONS) {
    const entries = json[section];
    if (!isRecord(entries)) continue;
    const sectionStart = source.indexOf(`"${section}"`);
    for (const [key, range] of Object.entries(entries)) {
      if (typeof range === "string" && LOCAL_RANGE.test(range)) continue;
      // `"alias": "npm:real@1"` installs `real` under another name.
      const aliased = typeof range === "string" ? /^npm:(.+?)(?:@[^@/]*)?$/.exec(range) : null;
      const name = aliased ? aliased[1] : key;
      // Type declarations describe a package; they are not one the code calls.
      if (name.startsWith("@types/")) continue;
      declared.push({ ecosystem: "npm", name, line: lineOfJsonKey(source, key, sectionStart), dev });
    }
  }
  return {
    declared,
    ...(typeof json.name === "string" && json.name ? { self: json.name } : {}),
  };
}

/* ------------------------------------------------------------------------ */
/* TOML                                                                      */
/* ------------------------------------------------------------------------ */

/** A line with its comment removed, respecting quoted strings. */
function withoutComment(line: string): string {
  let quote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    if (quote) {
      if (char === "\\" && quote === '"') i++;
      else if (char === quote) quote = null;
    } else if (char === '"' || char === "'") quote = char;
    else if (char === "#") return line.slice(0, i);
  }
  return line;
}

const STRING = /"((?:[^"\\]|\\.)*)"|'([^']*)'/g;

function stringsIn(text: string): string[] {
  return [...text.matchAll(STRING)].map((match) => match[1] ?? match[2] ?? "");
}

/** `[a.b]` or `[[a.b]]` as `a.b`, with quotes around segments removed. */
function tableHeader(line: string): string | null {
  const match = /^\s*\[\[?\s*(.+?)\s*\]\]?\s*$/.exec(line);
  return match ? match[1].replace(/\s*\.\s*/g, ".").replace(/["']/g, "") : null;
}

type TomlVisitor = {
  /** A `[table]` header. */
  table?: (table: string, line: number) => void;
  /** `key = value` in a table; `value` is the rest of the line. */
  key?: (table: string, key: string, value: string, line: number) => void;
  /** One string of the array a key opened, on the line it sits on. */
  item?: (table: string, key: string, item: string, line: number) => void;
};

function walkToml(source: string, visitor: TomlVisitor): void {
  let table = "";
  let array: string | null = null;
  source.split(/\r?\n/).forEach((raw, index) => {
    const line = index + 1;
    const text = withoutComment(raw);
    if (array !== null) {
      for (const item of stringsIn(text)) visitor.item?.(table, array, item, line);
      if (text.replace(STRING, "").includes("]")) array = null;
      return;
    }
    const header = tableHeader(text);
    if (header !== null) {
      table = header;
      visitor.table?.(table, line);
      return;
    }
    const pair = /^\s*("[^"]+"|'[^']+'|[A-Za-z0-9_.-]+)\s*=\s*(.*)$/.exec(text);
    if (!pair) return;
    const key = pair[1].replace(/["']/g, "");
    const value = pair[2];
    visitor.key?.(table, key, value, line);
    if (value.startsWith("[")) {
      for (const item of stringsIn(value)) visitor.item?.(table, key, item, line);
      if (!value.replace(STRING, "").includes("]")) array = key;
    }
  });
}

/* ------------------------------------------------------------------------ */
/* pyproject.toml                                                            */
/* ------------------------------------------------------------------------ */

/** Extras and groups that hold tooling rather than what the code runs on. */
const DEV_GROUP = /^(dev|develop|development|test|tests|testing|lint|linting|docs?|typing|types|ci)$/i;

/** The distribution a requirement string names: `requests[socks]>=2; python_version>"3"`. */
function requirementName(requirement: string): string | null {
  return /^\s*([A-Za-z0-9][A-Za-z0-9._-]*)/.exec(requirement)?.[1] ?? null;
}

function parsePyproject(source: string): Manifest {
  const declared: DeclaredPackage[] = [];
  let self: string | undefined;
  const add = (name: string | null, line: number, dev: boolean) => {
    if (name) declared.push({ ecosystem: "pypi", name, line, dev });
  };
  walkToml(source, {
    key(table, key, value, line) {
      if ((table === "project" || table === "tool.poetry") && key === "name") {
        self ??= stringsIn(value)[0];
        return;
      }
      // Poetry declares one package per key; `python` is the interpreter.
      const poetryGroup = /^tool\.poetry\.group\.([^.]+)\.dependencies$/.exec(table);
      if (table === "tool.poetry.dependencies" && key !== "python") add(key, line, false);
      else if (table === "tool.poetry.dev-dependencies" || poetryGroup) add(key, line, true);
    },
    item(table, key, item, line) {
      if (table === "project" && key === "dependencies") add(requirementName(item), line, false);
      else if (table === "project.optional-dependencies") add(requirementName(item), line, DEV_GROUP.test(key));
      else if (table === "dependency-groups") add(requirementName(item), line, true);
      else if (table === "tool.uv" && key === "dev-dependencies") add(requirementName(item), line, true);
    },
  });
  return { declared, ...(self ? { self } : {}) };
}

/* ------------------------------------------------------------------------ */
/* Cargo.toml                                                                */
/* ------------------------------------------------------------------------ */

/** A dependency table, with whether it is dev/build-only and the crate a `[deps.name]` header names. */
function cargoTable(table: string): { dev: boolean; crate?: string } | null {
  const match = /^(?:workspace\.|target\..+\.)?(dependencies|dev-dependencies|build-dependencies)(?:\.(.+))?$/.exec(table);
  if (!match) return null;
  return { dev: match[1] !== "dependencies", ...(match[2] ? { crate: match[2] } : {}) };
}

function parseCargo(source: string): Manifest {
  const declared: DeclaredPackage[] = [];
  let self: string | undefined;
  /** The `[dependencies.name]` entry being read, so `path` or `package` below it can amend it. */
  let open: DeclaredPackage | null = null;
  const drop = (entry: DeclaredPackage) => {
    const at = declared.indexOf(entry);
    if (at !== -1) declared.splice(at, 1);
  };
  walkToml(source, {
    table(table, line) {
      const section = cargoTable(table);
      open = null;
      if (section?.crate) {
        open = { ecosystem: "cargo", name: section.crate, line, dev: section.dev };
        declared.push(open);
      }
    },
    key(table, key, value, line) {
      if (table === "package" && key === "name") {
        self ??= stringsIn(value)[0];
        return;
      }
      const section = cargoTable(table);
      if (!section) return;
      if (open) {
        // A path dependency is the repository's own crate.
        if (key === "path") drop(open);
        else if (key === "package") open.name = stringsIn(value)[0] ?? open.name;
        return;
      }
      if (/\bpath\s*=/.test(value)) return;
      // `name.workspace = true` and `name = { package = "real" }` both name one crate.
      const renamed = /\bpackage\s*=\s*("[^"]+"|'[^']+')/.exec(value);
      const name = renamed ? renamed[1].slice(1, -1) : key.split(".")[0];
      declared.push({ ecosystem: "cargo", name, line, dev: section.dev });
    },
  });
  return { declared, ...(self ? { self } : {}) };
}
