/**
 * Page file writes — the one place a `<slug>.mdx` is created, replaced or
 * removed.
 *
 * Every export here runs inside {@link withWikiWrite}, the global one-writer-per
 * `.codewiki/` seam (ADR-0020): a page write and the routing-map rebuild that
 * follows it are one critical section, so a rebuild cannot publish an
 * `index.json` that omits a page written alongside it. The raw, unlocked
 * writers are module-private — there is no bypass to reach for.
 */

import { access, link, mkdir, rename, unlink } from "node:fs/promises";
import { constants } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { isValidSlug } from "./read";
import { slugify } from "./slug";
import { atomicReplace } from "@/lib/fs/atomic-file";
import { withWikiWrite } from "@/lib/wiki/runtime/expand-lock";

export { slugify } from "./slug";

/** A non-overwrite write lost the slug to an existing page. Callers can
 * re-resolve the slug and retry. */
export class PageExistsError extends Error {
  constructor(slug: string, path: string) {
    super(
      `Page "${slug}" already exists at ${path}. Pass overwrite:true to replace it.`,
    );
    this.name = "PageExistsError";
  }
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
 * Pick a slug that doesn't collide with an existing page — or with a reserved
 * route word. If the slugified candidate is free and valid, return it;
 * otherwise append `-2`, `-3`, … until it is. A title like "Graph" or "Drift"
 * slugifies onto a `/wiki/*` route (`RESERVED_SLUGS`), so it is *suffixed*
 * (`graph` → `graph-2`) exactly as `category-write.ts` mints Category slugs —
 * a Page may carry any title. Rejecting it here would throw away work already
 * done: both callers resolve the slug after the agent has authored the page.
 */
export async function resolveSlug(
  candidate: string,
  wikiDir: string,
): Promise<string> {
  const base = slugify(candidate);
  // `slugify` falls back to "page", so the only invalid base is a reserved word
  // and the suffixed form always clears it. Kept as a guard, not a live path.
  if (!isValidSlug(base) && !isValidSlug(`${base}-2`)) {
    throw new Error(`Cannot derive a valid slug from "${candidate}"`);
  }
  const dir = wikiDir;
  let slug = base;
  let i = 2;
  while (!isValidSlug(slug) || (await exists(join(dir, `${slug}.mdx`)))) {
    slug = `${base}-${i++}`;
  }
  return slug;
}

/** The raw write, without the wiki lock. Private: see {@link writePage}. */
async function writePageUnlocked(
  slug: string,
  mdxSource: string,
  options: { wikiDir: string; overwrite?: boolean },
): Promise<{ slug: string; path: string }> {
  const path = join(options.wikiDir, `${slug}.mdx`);

  await mkdir(dirname(path), { recursive: true });

  if (options.overwrite) {
    await atomicReplace(path, mdxSource);
    return { slug, path };
  }

  // Non-overwrite is a *claim*, so it cannot publish with `atomicReplace`'s
  // rename — that would clobber. It still stages through `atomicReplace` (the
  // one place staged bytes are fsynced before publication), onto a unique
  // sibling that the hardlink below then publishes. Unique per write:
  // concurrent writers to the same slug must not share a staging file, or one
  // can publish the other's half-written content.
  const staged = `${path}.${randomUUID()}.tmp`;
  await atomicReplace(staged, mdxSource);
  try {
    await link(staged, path);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EEXIST") {
      throw new PageExistsError(slug, path);
    }
    // Filesystem without hardlink support — fall back to the best-effort
    // check-then-rename. Loses the atomic claim but keeps working.
    if (code === "EPERM" || code === "ENOSYS" || code === "EXDEV") {
      if (await exists(path)) throw new PageExistsError(slug, path);
      await rename(staged, path);
      return { slug, path };
    }
    throw err;
  } finally {
    await unlink(staged).catch(() => {});
  }

  return { slug, path };
}

/**
 * Atomic write: stage the bytes in a unique sibling, then publish. Prevents a
 * reader from seeing a partial file during a long write, and (via
 * `atomicReplace`) fsyncs the staged bytes so a power loss cannot publish a
 * torn page. Creates the wiki directory if it does not exist.
 *
 * `overwrite` defaults to false; in that mode the publish step is an atomic
 * claim (hardlink fails on an existing target), so two concurrent writes to
 * the same slug cannot silently clobber each other — the loser gets a
 * PageExistsError and can re-resolve its slug. `overwrite: true` is
 * regen-in-place and replaces unconditionally via rename.
 *
 * Runs under the wiki write lock. An invalid slug is refused before the lock is
 * taken, so a rejected write touches nothing.
 */
export async function writePage(
  slug: string,
  mdxSource: string,
  options: { wikiDir: string; overwrite?: boolean },
): Promise<{ slug: string; path: string }> {
  if (!isValidSlug(slug)) {
    throw new Error(`Invalid slug "${slug}"`);
  }
  return withWikiWrite(options.wikiDir, () =>
    writePageUnlocked(slug, mdxSource, options),
  );
}

/**
 * Delete a page file. Returns true if a file was removed, false if it was
 * already gone. The caller is responsible for rebuilding the routing map and
 * for any inbound-link rewrites (see consolidation merge, ADR-0015).
 *
 * Runs under the wiki write lock; an invalid slug is refused before the lock is
 * taken, so a rejected delete touches nothing.
 */
export async function deletePage(
  slug: string,
  options: { wikiDir: string },
): Promise<boolean> {
  if (!isValidSlug(slug)) throw new Error(`Invalid slug "${slug}"`);
  const path = join(options.wikiDir, `${slug}.mdx`);
  return withWikiWrite(options.wikiDir, async () => {
    try {
      await unlink(path);
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw err;
    }
  });
}
