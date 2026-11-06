import { readdir, readFile } from "node:fs/promises";
import { extname, basename } from "node:path";
import type { PageType, Role } from "@/lib/wiki/page/schema";
import { STATIC_WIKI_ROUTE_SLUGS } from "./static-routes";
import { frontmatterBounds } from "@/lib/wiki/page/frontmatter";
import { scannableBodyLines } from "@/lib/wiki/page/body-view";
import { PAGE_FILE_EXTENSION, pagePath } from "./layout";

// Re-exported for the many existing importers; `layout.ts` owns the constant.

export type RawPage = {
  slug: string;
  /** Raw MDX source including frontmatter — passed directly to compileMDX. */
  source: string;
  /** Absolute path on disk for diagnostics. */
  path: string;
};

export type PageSummary = {
  slug: string;
  title: string;
  type: PageType;
  /** Structural role (ADR-0032); null ⇒ inferred by `roleOf`. */
  role?: Role | null;
  /** ISO timestamp from frontmatter `generated_at`, when present. */
  generatedAt: string | null;
  /** Immutable page id (ADR-0013); null on pre-migration pages. */
  id: string | null;
  /** Forest parent's page id; null ⇒ a root. */
  parent: string | null;
};

/** An `.mdx` file in the wiki directory that cannot be read as a page. */
type SkippedPageFile = {
  /** Filename as it sits on disk, e.g. `auth_flow.mdx`. */
  name: string;
  /** Why `readPage` would refuse it — see {@link isValidSlug}. */
  reason:
    | "reserved-slug"
    | "invalid-characters"
    | "noncanonical-extension";
};

/**
 * The one directory walk: split the wiki directory's `.mdx` files into the
 * readable page slugs and the ones no reader can open. Hidden files are ignored
 * entirely.
 *
 * The split matters because `readPage` refuses an invalid slug (a reserved
 * route word, or characters that could escape the directory), so a file like
 * `auth_flow.mdx` or `graph.mdx` would otherwise be *listed* and then silently
 * dropped by every sweep — invisible in the sidebar, the routing map, coverage
 * and the format-health scan alike, with nothing naming the file. Callers get
 * the slugs they can actually read plus the list they should report.
 *
 * `wikiDir` is the resolved wiki directory (ADR-0023) — the `wikiDir` half of a
 * resolved `WikiTarget` (`resolveAppWikiTarget` / `resolveAgentWikiTarget`), not
 * the source root. Same for the other readers below.
 */
export async function listPageFiles(
  wikiDir: string,
): Promise<{ slugs: string[]; skipped: SkippedPageFile[] }> {
  let entries: string[];
  try {
    entries = await readdir(wikiDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { slugs: [], skipped: [] };
    throw err;
  }
  const slugs: string[] = [];
  const skipped: SkippedPageFile[] = [];
  for (const name of entries.filter(
    (n) => extname(n).toLowerCase() === PAGE_FILE_EXTENSION && !n.startsWith("."),
  )) {
    const extension = extname(name);
    if (extension !== PAGE_FILE_EXTENSION) {
      // readPage synthesizes `${slug}.mdx`; accepting Auth.MDX here would make
      // the directory sweep claim a page no reader can open on case-sensitive
      // filesystems. Report it explicitly instead of dropping it.
      skipped.push({ name, reason: "noncanonical-extension" });
      continue;
    }
    const slug = basename(name, extension);
    if (isValidSlug(slug)) {
      slugs.push(slug);
      continue;
    }
    skipped.push({
      name,
      reason: RESERVED_SLUGS.has(slug.toLowerCase()) ? "reserved-slug" : "invalid-characters",
    });
  }
  return { slugs: slugs.sort(), skipped: skipped.sort((a, b) => a.name.localeCompare(b.name)) };
}

/**
 * List slugs of every readable `.mdx` page in the wiki directory, sorted. Files
 * whose name isn't a valid slug are omitted — `readPage` would return null for
 * them anyway; use {@link listPageFiles} when you also want to report them.
 */
export async function listSlugs(wikiDir: string): Promise<string[]> {
  return (await listPageFiles(wikiDir)).slugs;
}

/** Read a single page by slug. Returns null if the file does not exist. */
export async function readPage(
  slug: string,
  wikiDir: string,
): Promise<RawPage | null> {
  if (!isValidSlug(slug)) return null;
  const root = wikiDir;
  const path = pagePath(root, slug);
  try {
    const source = await readFile(path, "utf8");
    return { slug, source, path };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

/**
 * Slugs reserved for /wiki/* routes that aren't actual wiki pages. Pages with
 * these slugs are refused at read+write time so a generated page can't shadow
 * the route. Keep in sync with sibling routes under `src/app/(app)/wiki/`.
 */
export const RESERVED_SLUGS = new Set<string>(STATIC_WIKI_ROUTE_SLUGS);

/**
 * Slugs are stable filename keys and legacy URL segments. Restrict them to a
 * safe character set so a malicious slug can't escape the wiki directory via
 * `../`. Reserved slugs are also rejected so legacy page URLs can't shadow
 * non-page routes like `/wiki/plan`.
 */
export function isValidSlug(slug: string): boolean {
  if (RESERVED_SLUGS.has(slug.toLowerCase())) return false;
  return /^[a-z0-9][a-z0-9-]*$/i.test(slug);
}

/**
 * Pull the YAML frontmatter block from an MDX source as a flat key→string map.
 * Handles the narrow shape CodeWiki frontmatter uses — top-level scalars and
 * simple nested values. Not a real YAML parser; the schema-level keys we care
 * about for the sidebar (`title`, `type`) are always top-level scalars.
 * Consumed by `listPagesWithFrontmatter` (`wiki-pages.ts`).
 */
export function parseFrontmatterScalars(source: string): Record<string, string> {
  const bounds = frontmatterBounds(source);
  if (!bounds) return {};
  const block = source.slice(3, bounds.yamlEnd).trim();
  const out: Record<string, string> = {};
  for (const line of block.split("\n")) {
    const m = /^([A-Za-z_][A-Za-z0-9_]*):\s*(.*?)\s*$/.exec(line);
    if (!m) continue;
    let value = m[2];
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (value === "") continue;
    out[m[1]] = value;
  }
  return out;
}

/**
 * Pull the H2 headings out of an MDX source for the "On this page" rail.
 * Strips frontmatter and fenced code blocks first so headings *inside* example
 * code don't appear in the table of contents.
 */
export function extractH2Headings(source: string): string[] {
  const out: string[] = [];
  for (const { scanned, original } of scannableBodyLines(source)) {
    if (!/^##\s+/.test(scanned)) continue;
    const heading = /^##\s+(.+?)\s*$/.exec(original);
    if (heading) out.push(heading[1]);
  }
  return out;
}
