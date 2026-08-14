/**
 * Review queue for autonomous growth (ADR-0021).
 *
 * The interactive form of catch-up's "grown by agents" band: the queue of
 * ungated additive growth a user reviews asynchronously. Membership is every
 * page whose provenance is `selection`, `agent-expand`, or `direct` (Direct
 * authoring, ADR-0027) that was not present in the captured identity baseline
 * and that the user hasn't yet dismissed (accepted) — `outline` pages are
 * excluded (the outline pass is gated at birth). Grouped by provenance,
 * `agent-expand` and `direct` first ("grown while you were away"), then
 * `selection`. Creates only: a direct *update* to an existing page never
 * re-queues it (provenance is origin and the page id is immutable); updates
 * surface through catch-up's delta.
 *
 * Pure with respect to its inputs so it is unit-testable, mirroring the rest of
 * the catch-up engine. Baseline *selection* and the reviewed-set both live in
 * the caller (load.ts / the route), never here. Once a bulk baseline has been
 * captured, membership is identity-based and deliberately ignores
 * `generated_at`: updates preserve their page id, while genuinely-created
 * pages have a new one.
 */

import { pageIdCreatedAt } from "@/lib/wiki/id";

/** The provenances that flow through the review queue. `outline` never does. */
export type ReviewProvenance = "selection" | "agent-expand" | "direct";

/** One row of catch-up-relevant frontmatter, the queue's raw input. */
export type ReviewQueueMeta = {
  id: string | null;
  slug: string;
  title: string;
  provenance: string | null;
  generatedAt: string | null;
  parent: string | null;
  excerpt: string | null;
};

/** A page awaiting review, with the breadcrumb + excerpt the band renders. */
export type ReviewQueueItem = {
  id: string | null;
  slug: string;
  title: string;
  provenance: ReviewProvenance;
  generatedAt: string | null;
  /** The parent page's title, for the "deepens X" breadcrumb. */
  parentTitle: string | null;
  excerpt: string | null;
};

/** Agent-grown (`agent-expand`, `direct`) sorts ahead of selection — it
 * carries more "I wasn't here" risk. */
const PROV_RANK: Record<ReviewProvenance, number> = {
  "agent-expand": 0,
  direct: 0,
  selection: 1,
};

function isReviewProvenance(p: string | null): p is ReviewProvenance {
  return p === "selection" || p === "agent-expand" || p === "direct";
}

/**
 * Stable identity token used by a bulk review baseline. Valid pages use their
 * immutable id; a pre-migration page without an id falls back to its slug so a
 * bulk review cannot re-queue the same legacy file on every render.
 *
 * The slug fallback remains a valid match if a later migration stamps that
 * same file with an id. A deleted/recreated id-less page with the same slug is
 * therefore conservatively hidden too: its identity history is unknowable.
 */
export function reviewQueueIdentity(meta: Pick<ReviewQueueMeta, "id" | "slug">): string {
  return meta.id ?? `slug:${meta.slug}`;
}

/**
 * Legacy registries predate the identity baseline. Their immutable ULID-style
 * page ids still carry creation time, so use that as a creates-only fallback.
 * Unknown/legacy ids are conservatively excluded once a timestamp baseline is
 * present: there is no safe way to tell an old update from a new creation, and
 * showing them would make every generated_at restamp loop forever.
 */
function legacyCreatedAfter(meta: ReviewQueueMeta, lastReviewedAt: string): boolean {
  const baseline = Date.parse(lastReviewedAt);
  if (!Number.isFinite(baseline) || !meta.id) return false;
  const created = pageIdCreatedAt(meta.id);
  return created !== null && created > baseline;
}

/**
 * Build the review queue from page metas, the user's reviewed-set, and the
 * baseline timestamp. When `baselinePageIds` is present (including an empty
 * array), it is the identity snapshot captured by "Mark as caught up" and
 * `generated_at` is ignored. When it is absent, legacy registries use the
 * immutable ULID creation-time fallback described above. A page is included
 * when:
 *   - its provenance is `selection`, `agent-expand`, or `direct` (not `outline`),
 *   - its id isn't in the reviewed-set, and
 *   - it is outside the captured identity baseline and was created after the
 *     legacy timestamp (no timestamp ⇒ everything counts).
 * Sorted by provenance group, then newest-first, then title.
 */
export function buildReviewQueue(
  metas: ReviewQueueMeta[],
  reviewedPageIds: string[],
  lastReviewedAt: string | null,
  baselinePageIds?: string[],
): ReviewQueueItem[] {
  const reviewed = new Set(reviewedPageIds);
  const hasIdentityBaseline = baselinePageIds !== undefined;
  const baseline = new Set(baselinePageIds ?? []);
  const titleById = new Map(
    metas.filter((m) => m.id).map((m) => [m.id as string, m.title]),
  );
  return metas
    .filter((m) => isReviewProvenance(m.provenance))
    .filter((m) => !(m.id && reviewed.has(m.id)))
    .filter(
      (m) => {
        if (hasIdentityBaseline) {
          const identity = reviewQueueIdentity(m);
          const legacyIdentity = `slug:${m.slug}`;
          return !baseline.has(identity) && !baseline.has(legacyIdentity);
        }
        if (!lastReviewedAt) return true;
        return legacyCreatedAfter(m, lastReviewedAt);
      },
    )
    .map((m) => ({
      id: m.id,
      slug: m.slug,
      title: m.title,
      provenance: m.provenance as ReviewProvenance,
      generatedAt: m.generatedAt,
      parentTitle: m.parent ? (titleById.get(m.parent) ?? null) : null,
      excerpt: m.excerpt,
    }))
    .sort(
      (a, b) =>
        PROV_RANK[a.provenance] - PROV_RANK[b.provenance] ||
        (b.generatedAt ?? "").localeCompare(a.generatedAt ?? "") ||
        a.title.localeCompare(b.title),
    );
}

/**
 * First prose paragraph of an MDX body, flattened to a short plain-text
 * excerpt for the queue card. Skips frontmatter-less bodies' headings, fenced
 * code, and block JSX (our structural components) so the snippet reads as prose.
 */
export function excerptFromBody(body: string, max = 160): string | null {
  const cleaned = body
    .replace(/```[\s\S]*?```/g, "") // fenced code
    .replace(/^import .*$/gm, ""); // mdx imports, if any
  for (const rawLine of cleaned.split(/\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith("#")) continue; // heading
    if (line.startsWith("<") || line.startsWith("{")) continue; // block JSX
    // Strip inline markdown emphasis/link syntax to keep the snippet clean.
    const text = line
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1") // links/images → label
      .replace(/[*_`>#]/g, "")
      .trim();
    if (!text) continue;
    return text.length > max ? text.slice(0, max - 1).trimEnd() + "…" : text;
  }
  return null;
}
