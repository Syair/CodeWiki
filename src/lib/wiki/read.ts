import { readdir, readFile } from "node:fs/promises";
import { join, extname, basename } from "node:path";
import type { PageType, Role } from "./schema";

// Re-exported for the many existing importers; `layout.ts` owns the constant.
export { WIKI_DIR } from "./layout";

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

