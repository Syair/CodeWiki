import { readdir, readFile } from "node:fs/promises";
import { join, extname, basename } from "node:path";
import { PAGE_TYPES, type PageType } from "./schema";

/** Root of the wiki directory. Resolved against the codebase being documented. */
export const WIKI_DIR = ".codewiki";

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
  /** ISO timestamp from frontmatter `generated_at`, when present. */
  generatedAt: string | null;
  /** Immutable page id (ADR-0013); null on pre-migration pages. */
  id: string | null;
  /** Forest parent's page id; null ⇒ a root. */
  parent: string | null;
};

/**
 * List slugs of every `.mdx` page in the wiki directory. Hidden files are
 * skipped. Returned slugs are filenames without the extension.
 *
 * `wikiDir` is the resolved wiki directory (ADR-0023) — the `wikiDir` half of a
 * resolved `WikiTarget` (`resolveAppWikiTarget` / `resolveAgentWikiTarget`), not
 * the source root. Same for the other readers below.
 */
export async function listSlugs(wikiDir: string): Promise<string[]> {
  const root = wikiDir;
  let entries: string[];
  try {
    entries = await readdir(root);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  return entries
    .filter((name) => extname(name) === ".mdx" && !name.startsWith("."))
    .map((name) => basename(name, ".mdx"))
    .sort();
}

/** Read a single page by slug. Returns null if the file does not exist. */
export async function readPage(
  slug: string,
  wikiDir: string,
): Promise<RawPage | null> {
  if (!isValidSlug(slug)) return null;
  const root = wikiDir;
  const path = join(root, `${slug}.mdx`);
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
export const RESERVED_SLUGS = new Set<string>([
  "plan",
  "drift",
  "catchup",
  "consolidate",
  "graph",
]);

/**
 * Slugs are URL path segments — restrict to a safe character set so a
 * malicious slug can't escape the wiki directory via `../`. Reserved slugs
 * (see RESERVED_SLUGS) are also rejected so they can't shadow non-page
 * routes like `/wiki/plan`.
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
 */
function parseFrontmatterScalars(source: string): Record<string, string> {
  if (!source.startsWith("---")) return {};
  const close = source.indexOf("\n---", 3);
  if (close === -1) return {};
  const block = source.slice(3, close).trim();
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
  let body = source;
  if (body.startsWith("---")) {
    const close = body.indexOf("\n---", 3);
    if (close !== -1) body = body.slice(close + 4);
  }
  body = body.replace(/```[\s\S]*?```/g, "");
  const out: string[] = [];
  for (const line of body.split("\n")) {
    const m = /^##\s+(.+?)\s*$/.exec(line);
    if (m) out.push(m[1]);
  }
  return out;
}

/** Read every page's raw source, skipping unreadable ones. */
async function readAllPageSources(
  wikiDir: string,
): Promise<{ slug: string; source: string }[]> {
  const out: { slug: string; source: string }[] = [];
  for (const slug of await listSlugs(wikiDir)) {
    try {
      out.push({ slug, source: await readFile(join(wikiDir, `${slug}.mdx`), "utf8") });
    } catch {
      // skip unreadable pages
    }
  }
  return out;
}

/**
 * List every page in the wiki with its sidebar-relevant frontmatter scalars
 * (`title`, `type`). Pages whose frontmatter can't be parsed or whose `type`
 * isn't one of the known PAGE_TYPES are skipped, not thrown — the sidebar
 * should degrade gracefully if one page is malformed.
 *
 * Pass `pages` to reuse a render's shared page read (COD-47); omit it to read
 * from disk. The parse stays lenient (scalar-level, not the strict `splitPage`)
 * either way, so a page with valid title/type but malformed deeper frontmatter
 * still appears in the nav.
 */
export async function listPagesWithFrontmatter(
  wikiDir: string,
  pages?: { slug: string; source: string }[],
): Promise<PageSummary[]> {
  const sources = pages ?? (await readAllPageSources(wikiDir));
  const out: PageSummary[] = [];
  for (const { slug, source } of sources) {
    const fm = parseFrontmatterScalars(source);
    if (!fm.title) continue;
    if (!PAGE_TYPES.includes(fm.type as PageType)) continue;
    out.push({
      slug,
      title: fm.title,
      type: fm.type as PageType,
      generatedAt: fm.generated_at ?? null,
      id: fm.id ?? null,
      parent: fm.parent ?? null,
    });
  }
  return out;
}
