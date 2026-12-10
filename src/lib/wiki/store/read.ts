import { readdir, readFile } from "node:fs/promises";
import { extname, basename } from "node:path";
import type { PageType, Role } from "@/lib/wiki/page/schema";
import { GRANDFATHERED_ROUTE_SLUGS, REDIRECTED_WIKI_ROUTE_SLUGS, STATIC_WIKI_ROUTE_SLUGS } from "./static-routes";
import { scannableBodyLines } from "@/lib/wiki/page/body-view";
import { PAGE_FILE_EXTENSION, pagePath } from "./layout";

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
  /** Structural role; null ⇒ inferred by `roleOf`. */
  role?: Role | null;
  /** ISO timestamp from frontmatter `generated_at`, when present. */
  generatedAt: string | null;
  /** Immutable page id; null on pre-migration pages. */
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
 * the slugs they can actually read plus the list they should report, and
 * `shadowed`: the readable slugs whose legacy URL a route has since taken.
 *
 * `wikiDir` is the resolved wiki directory — the `wikiDir` half of a
 * resolved `WikiTarget` (`resolveAppWikiTarget` / `resolveAgentWikiTarget`), not
 * the source root. Same for the other readers below.
 */
export async function listPageFiles(
  wikiDir: string,
): Promise<{ slugs: string[]; skipped: SkippedPageFile[]; shadowed: string[] }> {
  let entries: string[];
  try {
    entries = await readdir(wikiDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { slugs: [], skipped: [], shadowed: [] };
    }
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
  return {
    slugs: slugs.sort(),
    skipped: skipped.sort((a, b) => a.name.localeCompare(b.name)),
    // Readable, so not skipped, and still worth naming: a route now answers
    // the legacy URL each of these Pages had (`GRANDFATHERED_ROUTE_SLUGS`).
    shadowed: slugs.filter(isRouteShadowedSlug),
  };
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
 * the route. Keep in sync with sibling routes under `src/app/(app)/wiki/`, and
 * with the redirects `src/proxy.ts` answers in their place.
 */
export const RESERVED_SLUGS = new Set<string>([...STATIC_WIKI_ROUTE_SLUGS, ...REDIRECTED_WIKI_ROUTE_SLUGS]);

/**
 * Slugs are stable filename keys and legacy URL segments. Restrict them to a
 * safe character set so a malicious slug can't escape the wiki directory via
 * `../`. Reserved slugs are also rejected so legacy page URLs can't shadow
 * non-page routes like `/wiki/plan`.
 */
export function isValidSlug(slug: string): boolean {
  if (RESERVED_SLUGS.has(slug.toLowerCase()) && !isRouteShadowedSlug(slug)) return false;
  return /^[a-z0-9][a-z0-9-]*$/i.test(slug);
}

/**
 * A storage slug an existing Page may keep although a route took its legacy
 * URL. The Page file is read and written as before; see
 * `GRANDFATHERED_ROUTE_SLUGS`.
 */
export function isRouteShadowedSlug(slug: string): boolean {
  return GRANDFATHERED_ROUTE_SLUGS.includes(slug.toLowerCase());
}

/**
 * Whether a new Page may be given `slug`. Stricter than {@link isValidSlug}:
 * every route word is refused, the grandfathered ones included, so the set of
 * Pages a route shadows never grows.
 */
export function isMintableSlug(slug: string): boolean {
  return isValidSlug(slug) && !RESERVED_SLUGS.has(slug.toLowerCase());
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
