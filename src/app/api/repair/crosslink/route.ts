/**
 * Apply one page-graph cross-link fix (drift dashboard → Page graph).
 *
 *   { slug, from, to: "Title" } → re-point every `<CrossLink page="from">` in
 *      the page to the existing page `to` (the title-drift fix), then bind it
 *      to that page's id so it survives future renames.
 *   { slug, from, to: null }    → unwrap the dangling links to plain text (the
 *      fallback for a target that genuinely doesn't exist).
 *
 * Pure tag transforms live in `crosslinks.ts`; this is the thin HTTP + write
 * layer. The page is rewritten in place and the routing map rebuilt; not
 * auto-committed — git stays the undo, like consolidation.
 */

import { NextResponse } from "next/server";
import { z } from "zod";
import { resolveAppWikiTarget } from "@/lib/wiki/target";
import { isValidSlug, readPage } from "@/lib/wiki/read";
import { writePage } from "@/lib/wiki/write";
import { withWikiWrite } from "@/lib/wiki/expand-lock";
import {
  loadOrBuildRoutingMap,
  reportRoutingMapRebuildFailure,
  writeRoutingMap,
} from "@/lib/wiki/routing-map";
import {
  bindCrossLinkIds,
  repointCrossLinkTitle,
  unwrapCrossLink,
} from "@/lib/wiki/crosslinks";
import { internalError, jsonError } from "@/app/api/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const BodySchema = z.object({
  slug: z.string().min(1),
  from: z.string().min(1),
  /** New target title, or null to remove the link (unwrap to text). */
  to: z.string().min(1).nullable(),
});

export async function POST(req: Request) {
  let body: z.infer<typeof BodySchema>;
  try {
    body = BodySchema.parse(await req.json());
  } catch {
    return jsonError("Invalid request body", 400);
  }
  if (!isValidSlug(body.slug)) {
    return jsonError(`Invalid slug "${body.slug}"`, 400);
  }

  const { wikiDir } = await resolveAppWikiTarget();
  const raw = await readPage(body.slug, wikiDir);
  if (!raw) {
    return jsonError(`Page "${body.slug}" not found`, 404);
  }

  const map = await loadOrBuildRoutingMap(wikiDir);

  let source: string;
  let count: number;

  if (body.to !== null) {
    // Re-point: the new target must already exist (re-pointing to a missing
    // page would just move the dangling link, not fix it).
    if (!map.pages.some((p) => p.title === body.to)) {
      return jsonError(`No page titled "${body.to}"`, 400);
    }
    const r = repointCrossLinkTitle(raw.source, body.from, body.to);
    if (r.repointed === 0) {
      return jsonError(
        `No cross-link to "${body.from}" found in "${body.slug}" — the page may have changed.`,
        409,
      );
    }
    // Re-bind so the re-pointed link carries the new target's id (ADR-0013).
    source = bindCrossLinkIds(r.body, map);
    count = r.repointed;
  } else {
    const r = unwrapCrossLink(raw.source, body.from);
    if (r.removed === 0) {
      return jsonError(
        `No cross-link to "${body.from}" found in "${body.slug}".`,
        409,
      );
    }
    source = r.body;
    count = r.removed;
  }

  try {
    // Write and rebuild as one critical section, so a concurrent rebuild
    // cannot publish an index.json that predates this page (ADR-0020).
    await withWikiWrite(wikiDir, async () => {
      await writePage(body.slug, source, { wikiDir, overwrite: true });
      // Rebuild the derived map so the now-resolved link (and any id binding)
      // is reflected. Best-effort — the page is already saved.
      await writeRoutingMap(wikiDir).catch((error) => {
        reportRoutingMapRebuildFailure(`api/repair/crosslink "${body.slug}"`, error);
      });
    });
  } catch (err) {
    return internalError(`api/repair/crosslink "${body.slug}"`, err);
  }

  return NextResponse.json({ ok: true, count });
}
