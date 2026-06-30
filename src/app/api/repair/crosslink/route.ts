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
import {
  loadOrBuildRoutingMap,
  writeRoutingMap,
} from "@/lib/wiki/routing-map";
import {
  bindCrossLinkIds,
  repointCrossLinkTitle,
  unwrapCrossLink,
} from "@/lib/wiki/crosslinks";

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
    return new Response("Invalid request body", { status: 400 });
  }
  if (!isValidSlug(body.slug)) {
    return new Response(`Invalid slug "${body.slug}"`, { status: 400 });
  }

  const { wikiDir } = await resolveAppWikiTarget();
  const raw = await readPage(body.slug, wikiDir);
  if (!raw) {
    return new Response(`Page "${body.slug}" not found`, { status: 404 });
  }

  const map = await loadOrBuildRoutingMap(wikiDir);

  let source: string;
  let count: number;

  if (body.to !== null) {
    // Re-point: the new target must already exist (re-pointing to a missing
    // page would just move the dangling link, not fix it).
    if (!map.pages.some((p) => p.title === body.to)) {
      return new Response(`No page titled "${body.to}"`, { status: 400 });
    }
    const r = repointCrossLinkTitle(raw.source, body.from, body.to);
    if (r.repointed === 0) {
      return new Response(
        `No cross-link to "${body.from}" found in "${body.slug}" — the page may have changed.`,
        { status: 409 },
      );
    }
    // Re-bind so the re-pointed link carries the new target's id (ADR-0013).
    source = bindCrossLinkIds(r.body, map);
    count = r.repointed;
  } else {
    const r = unwrapCrossLink(raw.source, body.from);
    if (r.removed === 0) {
      return new Response(
        `No cross-link to "${body.from}" found in "${body.slug}".`,
        { status: 409 },
      );
    }
    source = r.body;
    count = r.removed;
  }

  try {
    await writePage(body.slug, source, { wikiDir, overwrite: true });
  } catch (err) {
    console.error(`[api/repair/crosslink] write failed for "${body.slug}":`, err);
    return new Response(
      `Failed to write the page: ${err instanceof Error ? err.message : String(err)}`,
      { status: 500 },
    );
  }

  // Rebuild the derived map so the now-resolved link (and any id binding) is
  // reflected. Best-effort — the page is already saved.
  await writeRoutingMap(wikiDir).catch(() => {});

  return NextResponse.json({ ok: true, count });
}
