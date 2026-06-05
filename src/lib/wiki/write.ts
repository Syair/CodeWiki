import { mkdir, rename, writeFile, access } from "node:fs/promises";
import { constants } from "node:fs";
import { dirname, join } from "node:path";
import { WIKI_DIR, isValidSlug } from "./read";

/**
 * Build a URL-safe slug from a title. Kebab-case, lowercased, ASCII-only.
 * Strips diacritics, drops anything that isn't a-z 0-9 or hyphen, collapses
 * runs of hyphens.
 */
export function slugify(title: string): string {
  const ascii = title
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "") // strip combining marks
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-{2,}/g, "-");
  // Per isValidSlug, the slug must start with a-z0-9.
  return ascii || "page";
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Pick a slug that doesn't collide with an existing page. If the candidate is
 * free, return it; otherwise append `-2`, `-3`, … until free.
 */
export async function resolveSlug(
  candidate: string,
  cwd: string = process.cwd(),
): Promise<string> {
  const base = slugify(candidate);
  if (!isValidSlug(base)) {
    throw new Error(`Cannot derive a valid slug from "${candidate}"`);
  }
  const dir = join(cwd, WIKI_DIR);
  let slug = base;
  let i = 2;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const path = join(dir, `${slug}.mdx`);
    if (!(await exists(path))) return slug;
    slug = `${base}-${i++}`;
  }
}

/**
 * Atomic write: write to `<slug>.mdx.tmp` and rename. Prevents a reader from
 * seeing a partial file during a long write. Creates the wiki directory if it
 * does not exist.
 *
 * `overwrite` defaults to false; pass true for regen-in-place.
 */
export async function writePage(
  slug: string,
  mdxSource: string,
  options: { cwd?: string; overwrite?: boolean } = {},
): Promise<{ slug: string; path: string }> {
  if (!isValidSlug(slug)) {
    throw new Error(`Invalid slug "${slug}"`);
  }
  const cwd = options.cwd ?? process.cwd();
  const dir = join(cwd, WIKI_DIR);
  const path = join(dir, `${slug}.mdx`);
  const tmp = `${path}.tmp`;

  await mkdir(dirname(path), { recursive: true });

  if (!options.overwrite && (await exists(path))) {
    throw new Error(
      `Page "${slug}" already exists at ${path}. Pass overwrite:true to replace it.`,
    );
  }

  await writeFile(tmp, mdxSource, "utf8");
  await rename(tmp, path);

  return { slug, path };
}
