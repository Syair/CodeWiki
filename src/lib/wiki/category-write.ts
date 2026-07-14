/**
 * Apply a Category plan to disk (ADR-0032): mint the reference-less Category
 * grouping pages and re-parent each Area overview under its Category. This is
 * the structural write behind Consolidation's ownership of the Category tier —
 * it creates the grouping pages the glossary long reserved.
 *
 * A Category page is deliberately thin: `type: overview` + `role: category`,
 * `provenance: structural` (so it never enters the Review queue), **no
 * references** (so Coverage never sees it), and a short authored intro as its
 * body. The mechanical child-Area index is rendered from the forest at read
 * time — never authored here, so it cannot rot (ADR-0032).
 */

import { joinPage } from "@/lib/drift/frontmatter";
import { loadPageDocs } from "@/lib/wiki/wiki-pages";
import { newPageId } from "@/lib/wiki/id";
import { slugify } from "@/lib/wiki/slug";
import { isValidSlug } from "@/lib/wiki/read";
import { writePage } from "@/lib/wiki/write";
import type { CategoryPlan } from "@/lib/wiki/category-rollup";

export type CreatedCategory = { id: string; slug: string; title: string };

/** The Category page body at creation: the agent's one-line purpose as the
 *  seed intro. Consolidation regenerates this when membership changes; the
 *  child-Area list is rendered from the forest, never written into the body. */
function categoryBody(purpose: string): string {
  return `${purpose.trim()}\n`;
}

/**
 * Pick a slug free of collisions with an existing page, an earlier creation, or
 * a reserved route word (`drift`, `plan`, …). A reserved or otherwise invalid
 * base is suffixed (`drift` → `drift-2`) rather than rejected, so a Category may
 * carry any title.
 */
function uniqueSlug(title: string, taken: Set<string>): string {
  const base = slugify(title);
  let slug = base;
  let n = 2;
  while (!isValidSlug(slug) || taken.has(slug)) slug = `${base}-${n++}`;
  taken.add(slug);
  return slug;
}

/**
 * Create the Category pages and re-parent their Areas. `sha` is stamped as each
 * new page's `generated_at_sha`; `now` (injected for determinism) as
 * `generated_at`. Returns the created Categories. Idempotency and rebalancing of
 * an *existing* tier are Consolidation's concern (next slice); this is the
 * primitive both the bootstrap seed and a rebalance apply.
 */
export async function applyCategoryPlan(input: {
  wikiDir: string;
  plan: CategoryPlan;
  sha: string;
  now?: Date;
}): Promise<{ created: CreatedCategory[] }> {
  const { wikiDir, plan, sha } = input;
  const now = input.now ?? new Date();
  const docs = await loadPageDocs(wikiDir);
  const docById = new Map(docs.map((d) => [d.id, d] as const));
  const taken = new Set(docs.map((d) => d.slug));

  const created: CreatedCategory[] = [];
  for (const cat of plan.categories) {
    const id = newPageId(now.getTime());
    const slug = uniqueSlug(cat.title, taken);
    const data: Record<string, unknown> = {
      id,
      title: cat.title,
      type: "overview",
      role: "category",
      provenance: "structural",
      generated_at_sha: sha,
      generated_at: now.toISOString(),
      references: [],
    };
    await writePage(slug, joinPage(data, categoryBody(cat.purpose)), { wikiDir });
    created.push({ id, slug, title: cat.title });

    for (const areaId of cat.areaIds) {
      const doc = docById.get(areaId);
      if (!doc) continue; // an area that vanished between plan and apply — skip.
      doc.data.parent = id;
      doc.data.role = "area";
      await writePage(doc.slug, joinPage(doc.data, doc.body), {
        wikiDir,
        overwrite: true,
      });
    }
  }
  return { created };
}
