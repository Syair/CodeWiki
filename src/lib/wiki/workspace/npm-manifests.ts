/**
 * The npm ecosystem's reader for **Workspace** package dependencies: which
 * packages one checkout publishes and which it depends on, read from its
 * `package.json` files. A checkout may hold several packages, listed by a
 * `pnpm-workspace.yaml` or the root manifest's `workspaces` field.
 *
 * One reader per ecosystem: pyproject, go.mod or Cargo.toml would each be a
 * file beside this one returning the same {@link PackageManifests}, so the
 * matching between members never learns a manifest format.
 */

import { readdir, readFile } from "node:fs/promises";
import nodePath, { join, type PlatformPath } from "node:path";
import { parse as parseYaml } from "yaml";

/** The manifest fields a dependency is read from, in the order they are read. */
export const DEPENDENCY_FIELDS = ["dependencies", "devDependencies", "peerDependencies"] as const;
export type DependencyField = (typeof DEPENDENCY_FIELDS)[number];

/** One dependency as a manifest spells it. */
export type DeclaredDependency = {
  /** The manifest, relative to the checkout's root, with `/` separators on every platform. */
  manifest: string;
  packageName: string;
  /** The version range as written: `^1.2.0`, `workspace:*`, a file: or git URL. */
  range: string;
  field: DependencyField;
};

/** What one checkout publishes and depends on. */
export type PackageManifests = {
  /** Package names the checkout publishes, each once, root manifest first. */
  publishes: string[];
  dependsOn: DeclaredDependency[];
};

/** Why a checkout's manifests cannot be read. */
export type ManifestGap = {
  kind: "no-manifest" | "unreadable-manifest";
  /** Authored for the reader: names the file. */
  message: string;
};

export type ManifestRead = { ok: true; manifests: PackageManifests } | { ok: false; gap: ManifestGap };

/** Directories a workspace glob never descends into. */
const SKIPPED_DIRS = new Set(["node_modules", ".git"]);
/**
 * Deepest a `**` glob walks. A package list names directories a few levels
 * down; the bound keeps a stray `**` from reading a whole checkout.
 */
const MAX_GLOB_DEPTH = 6;

type Manifest = Record<string, unknown>;

type ManifestIO = {
  readText: (path: string) => Promise<string>;
  children: (path: string) => Promise<string[]>;
  visit?: () => void;
};

/** `file` relative to `root`, spelled with `/` whatever the platform's separator. */
export function manifestLabel(
  root: string,
  file: string,
  path: Pick<PlatformPath, "relative" | "sep"> = nodePath,
): string {
  return path.relative(root, file).split(path.sep).join("/");
}

async function readManifest(path: string, io: ManifestIO): Promise<Manifest | "missing"> {
  let text: string;
  try {
    text = await io.readText(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return "missing";
    throw err;
  }
  const parsed: unknown = JSON.parse(text);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("not a JSON object");
  }
  return parsed as Manifest;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

/** The package globs a root lists: pnpm's file first, then the manifest's `workspaces`. */
async function packageGlobs(root: string, rootManifest: Manifest | null, io: ManifestIO): Promise<string[]> {
  const globs: string[] = [];
  try {
    const parsed: unknown = parseYaml(await io.readText(join(root, "pnpm-workspace.yaml")));
    if (parsed && typeof parsed === "object") globs.push(...stringList((parsed as Manifest).packages));
  } catch {
    // No pnpm workspace file, or one that does not parse: the manifest's field may still list them.
  }
  const field = rootManifest?.workspaces;
  globs.push(...stringList(field));
  if (field && typeof field === "object" && !Array.isArray(field)) {
    globs.push(...stringList((field as Manifest).packages));
  }
  return globs;
}

function segmentPattern(segment: string): RegExp {
  const escaped = segment.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]");
  return new RegExp(`^${escaped}$`);
}

async function subdirectories(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory() && !SKIPPED_DIRS.has(entry.name))
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}

/** The directories under `root` a glob of `/`-separated segments names. */
async function expandGlob(root: string, segments: readonly string[], io: ManifestIO, depth = 0): Promise<string[]> {
  io.visit?.();
  if (segments.length === 0) return [root];
  const [head, ...rest] = segments;
  if (head === "**") {
    const here = await expandGlob(root, rest, io, depth);
    if (depth >= MAX_GLOB_DEPTH) return here;
    const names = await io.children(root);
    const expand = (name: string) => expandGlob(join(root, name), segments, io, depth + 1);
    if (!io.visit) return [...here, ...(await Promise.all(names.map(expand))).flat()];
    for (const name of names) here.push(...await expand(name));
    return here;
  }
  if (!/[*?]/.test(head!)) return expandGlob(join(root, head!), rest, io, depth + 1);
  const pattern = segmentPattern(head!);
  const names = (await io.children(root)).filter((name) => pattern.test(name));
  const expand = (name: string) => expandGlob(join(root, name), rest, io, depth + 1);
  if (!io.visit) return (await Promise.all(names.map(expand))).flat();
  const below: string[] = [];
  for (const name of names) below.push(...await expand(name));
  return below;
}

function globSegments(glob: string): string[] {
  return glob
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .split("/")
    .filter((segment) => segment !== "" && segment !== ".");
}

/** The package directories a root lists, root excluded, each once in a stable order. */
async function packageDirs(root: string, globs: readonly string[], io: ManifestIO): Promise<string[]> {
  const include = globs.filter((glob) => !glob.startsWith("!"));
  const exclude = globs.filter((glob) => glob.startsWith("!")).map((glob) => glob.slice(1));
  const found = new Set<string>();
  for (const glob of include) {
    for (const dir of await expandGlob(root, globSegments(glob), io)) found.add(dir);
  }
  const excluded = new Set<string>();
  for (const glob of exclude) {
    for (const dir of await expandGlob(root, globSegments(glob), io)) excluded.add(dir);
  }
  found.delete(root);
  return [...found].filter((dir) => !excluded.has(dir)).sort();
}

/**
 * The packages the checkout at `root` publishes and depends on. A root with
 * no `package.json` and no package list is a gap of its own kind: it is not
 * an npm checkout, which is not an error. A manifest that does not parse is
 * the other kind and names its file. Never throws.
 */
export async function readNpmManifests(root: string, scoped?: ManifestIO): Promise<ManifestRead> {
  const io = scoped ?? { readText: (path) => readFile(path, "utf8"), children: subdirectories };
  const rootPath = join(root, "package.json");
  let rootManifest: Manifest | null;
  try {
    const read = await readManifest(rootPath, io);
    rootManifest = read === "missing" ? null : read;
  } catch {
    return {
      ok: false,
      gap: { kind: "unreadable-manifest", message: `Cannot read ${rootPath} as a package manifest` },
    };
  }

  const manifests: { path: string; manifest: Manifest }[] = rootManifest
    ? [{ path: rootPath, manifest: rootManifest }]
    : [];
  const globs = await packageGlobs(root, rootManifest, io);
  if (scoped && (globs.length > 256 || globs.some((raw) => {
    const glob = raw.replace(/^!/, "");
    const segments = globSegments(glob);
    return /^[/\\]/.test(glob) || segments.length > MAX_GLOB_DEPTH || segments.some((part) => part === ".." || part.includes(":") ||
      part.length > 128 || (part !== "**" && (part.match(/\*/g)?.length ?? 0) > 1));
  }))) return { ok: false, gap: { kind: "unreadable-manifest", message: "Workspace package globs exceed the scoped reader's limits." } };
  for (const dir of await packageDirs(root, globs, io)) {
    const path = join(dir, "package.json");
    try {
      const read = await readManifest(path, io);
      // A directory the glob matches that holds no manifest is no package.
      if (read !== "missing") manifests.push({ path, manifest: read });
    } catch {
      return {
        ok: false,
        gap: { kind: "unreadable-manifest", message: `Cannot read ${path} as a package manifest` },
      };
    }
  }
  if (manifests.length === 0) {
    return { ok: false, gap: { kind: "no-manifest", message: `No package.json at ${root}` } };
  }

  const publishes: string[] = [];
  const dependsOn: DeclaredDependency[] = [];
  for (const { path, manifest } of manifests) {
    if (typeof manifest.name === "string" && manifest.name && !publishes.includes(manifest.name)) {
      publishes.push(manifest.name);
    }
    const label = manifestLabel(root, path);
    for (const field of DEPENDENCY_FIELDS) {
      const block = manifest[field];
      if (!block || typeof block !== "object" || Array.isArray(block)) continue;
      for (const [packageName, range] of Object.entries(block as Manifest)) {
        if (typeof range === "string") dependsOn.push({ manifest: label, packageName, range, field });
      }
    }
  }
  return { ok: true, manifests: { publishes, dependsOn } };
}
