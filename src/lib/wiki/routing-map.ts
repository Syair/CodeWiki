/**
 * The routing map (ADR-0013): a committed, derived index of the whole wiki at
 * `.codewiki/index.json`. It is the single artifact that
 *
 *   - materializes the reverse index (code file → page ids that cite it),
 *   - carries the navigation forest (each page's parent),
 *   - and serves as the offline contract an external agent reads to navigate
 *     and to detect coverage gaps (ADR-0014).
 *
 * The pages stay the source of truth; this map is a *cache*. It is regenerated
 * on every structural change and is fully rebuildable from page frontmatter at
 * any time (`writeRoutingMap`), so an out-of-band edit only desyncs it until
 * the next rebuild.
 */

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { splitPage, joinPage } from "@/lib/drift/frontmatter";
import type { Frontmatter, PageType, Provenance } from "@/lib/wiki/schema";
import { newPageId } from "@/lib/wiki/id";
import { WIKI_DIR, listSlugs, readPage } from "@/lib/wiki/read";

export const ROUTING_MAP_FILE = "index.json";
export const ROUTING_MAP_VERSION = 1 as const;

/** One page as the pure builder sees it — already parsed off disk. */
export type PageInput = {
  id: string;
  slug: string;
  title: string;
  type: PageType;
  parent: string | null;
  provenance: Provenance | null;
  /** Distinct code file paths this page cites. */
  referencePaths: string[];
};

export type RoutingMapEntry = {
  id: string;
  slug: string;
  /** Location within `.codewiki/` (flat `<slug>.mdx` until on-disk nesting lands). */
  path: string;
  title: string;
  type: PageType;
  parent: string | null;
  provenance: Provenance | null;
  references: string[];
};

export type RoutingMap = {
  version: typeof ROUTING_MAP_VERSION;
  pages: RoutingMapEntry[];
  /** Reverse index: code file path → ids of pages that cite it. */
  byFile: Record<string, string[]>;
};

function distinct(values: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const v of values) {
    if (!seen.has(v)) {
      seen.add(v);
      out.push(v);
    }
  }
  return out;
}

/** Code file paths a page's frontmatter `references:` point at, de-duplicated. */
export function referencePaths(fm: Frontmatter): string[] {
  return distinct(fm.references.map((r) => r.path));
}

/**
 * Pure: assemble a routing map from already-parsed page inputs. Pages are
 * emitted in slug order so the map (and its git diff) is stable; `byFile`
 * lists citing page ids in that same order.
 */
export function buildRoutingMap(pages: PageInput[]): RoutingMap {
  const entries: RoutingMapEntry[] = pages
    .map((p) => ({
      id: p.id,
      slug: p.slug,
      path: `${p.slug}.mdx`,
      title: p.title,
      type: p.type,
      parent: p.parent,
      provenance: p.provenance,
      references: distinct(p.referencePaths),
    }))
    .sort((a, b) => a.slug.localeCompare(b.slug));

  const byFile: Record<string, string[]> = {};
  for (const entry of entries) {
    for (const file of entry.references) {
      (byFile[file] ??= []).push(entry.id);
    }
  }
  return { version: ROUTING_MAP_VERSION, pages: entries, byFile };
}

/**
 * Read every page off disk into the builder's input shape. Pages without an
 * `id` are skipped (run `ensurePageIds` first); unparseable pages are skipped,
 * not thrown — the map degrades gracefully like the other wiki sweeps.
 */
export async function pageInputsFromDisk(cwd: string): Promise<PageInput[]> {
  const out: PageInput[] = [];
  for (const slug of await listSlugs(cwd)) {
    const raw = await readPage(slug, cwd);
    if (!raw) continue;
    const split = splitPage(raw.source);
    if (!split || !split.frontmatter.id) continue;
    const fm = split.frontmatter;
    out.push({
      id: fm.id!,
      slug,
      title: fm.title,
      type: fm.type,
      parent: fm.parent ?? null,
      provenance: fm.provenance ?? null,
      referencePaths: referencePaths(fm),
    });
  }
  return out;
}

async function atomicWrite(path: string, contents: string): Promise<void> {
  const tmp = `${path}.${randomUUID()}.tmp`;
  await writeFile(tmp, contents, "utf8");
  await rename(tmp, path);
}

/**
 * Rebuild the routing map from the pages on disk and write it atomically to
 * `.codewiki/index.json`. Returns the map that was written.
 */
export async function writeRoutingMap(cwd: string): Promise<RoutingMap> {
  const map = buildRoutingMap(await pageInputsFromDisk(cwd));
  const dir = join(cwd, WIKI_DIR);
  await mkdir(dir, { recursive: true });
  await atomicWrite(join(dir, ROUTING_MAP_FILE), JSON.stringify(map, null, 2) + "\n");
  return map;
}

/** Load the committed routing map, or null if it hasn't been built yet. */
export async function loadRoutingMap(cwd: string): Promise<RoutingMap | null> {
  try {
    const raw = await readFile(join(cwd, WIKI_DIR, ROUTING_MAP_FILE), "utf8");
    const parsed = JSON.parse(raw) as RoutingMap;
    if (parsed?.version !== ROUTING_MAP_VERSION) return null;
    return parsed;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

/**
 * Stamp identity frontmatter (ADR-0013) onto a freshly generated page's MDX:
 * its immutable `id`, its `provenance`, and (optionally) its forest `parent`.
 * Pure — returns the rewritten source. On regen the caller passes the *existing*
 * id so identity survives. A `null` parent clears the key (the page is a root).
 * If the source has no parseable frontmatter it is returned untouched.
 */
export function stampIdentity(
  source: string,
  opts: { id: string; provenance?: Provenance; parent?: string | null },
): string {
  const split = splitPage(source);
  if (!split) return source;
  split.data.id = opts.id;
  if (opts.provenance !== undefined) split.data.provenance = opts.provenance;
  if (opts.parent !== undefined) {
    if (opts.parent === null) delete split.data.parent;
    else split.data.parent = opts.parent;
  }
  return joinPage(split.data, split.body);
}

export type StampedId = { slug: string; id: string };

/**
 * Migration (ADR-0013): stamp an immutable `id` on every page that lacks one,
 * and default `provenance` to `outline` (pre-pivot pages all came from the
 * outline pass). Idempotent — a page that already has an id is left untouched.
 * Parent assignment is *not* done here; that's the first Consolidation run
 * (ADR-0015). Returns the pages that were freshly stamped.
 */
export async function ensurePageIds(cwd: string): Promise<StampedId[]> {
  const stamped: StampedId[] = [];
  for (const slug of await listSlugs(cwd)) {
    const raw = await readPage(slug, cwd);
    if (!raw) continue;
    const split = splitPage(raw.source);
    if (!split) continue;
    if (split.frontmatter.id) continue;

    const id = newPageId();
    split.data.id = id;
    if (split.data.provenance === undefined) split.data.provenance = "outline";
    await atomicWrite(raw.path, joinPage(split.data, split.body));
    stamped.push({ slug, id });
  }
  return stamped;
}
