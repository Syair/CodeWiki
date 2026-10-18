/**
 * Repair one page-graph CrossLink (drift dashboard → Page graph).
 *
 *   repoint  — re-point every `<CrossLink page="from">` at an existing Page,
 *              then bind it to that Page's id so it survives future renames.
 *   unwrap   — turn the dangling links into plain text, the honest fallback
 *              when the target genuinely does not exist.
 *
 * Pure tag transforms live in `crosslinks.ts`. This is the operation around
 * them: it lives in the wiki layer rather than in a route handler so the HTTP
 * surface and the **Live endpoint** can reach the same behavior, and so the
 * rewritten Page goes through **Publication** like every other write — a
 * repaired link that no longer compiles is not a repair (ADR-0047).
 */

import type { GitPort } from "@/lib/git";
import type { CallerAuthority } from "@/lib/wiki/publish/caller-authority";
import { withWikiWrite } from "@/lib/wiki/runtime/expand-lock";
import { isValidSlug, readPage } from "@/lib/wiki/page/read";
import { prepare, publish } from "@/lib/wiki/publish/publication";
import { loadOrBuildRoutingMap } from "@/lib/wiki/page/routing-map";
import {
  bindCrossLinkIds,
  repointCrossLinkTitle,
  unwrapCrossLink,
} from "@/lib/wiki/links/crosslinks";

export type CrossLinkRepairInput = {
  slug: string;
  /** The title the broken CrossLink currently names. */
  from: string;
  /** New target title, or null to unwrap the link to plain text. */
  to: string | null;
};

export type CrossLinkRepairResult =
  | { status: "repaired"; count: number }
  | { status: "invalid"; errors: string[] }
  | { status: "not-found"; slug: string }
  | { status: "no-such-target"; title: string }
  | { status: "no-such-link"; from: string };

export async function repairCrossLink(
  input: CrossLinkRepairInput,
  target: { cwd: string; wikiDir: string; git?: GitPort },
  opts: {
    /** Who the rewrite acts for (ADR-0059), passed to Publication as is. */
    authority: CallerAuthority;
  },
): Promise<CrossLinkRepairResult> {
  if (!isValidSlug(input.slug)) {
    return { status: "invalid", errors: [`Invalid slug "${input.slug}"`] };
  }

  // The read and the write are one critical section: the rewrite is prepared
  // against the bytes read here, and publish() refuses to write once the Page
  // on disk has moved away from them (ADR-0059). Read under the same lock, a
  // concurrent writer can only land before the read, never between the two.
  return withWikiWrite(target.wikiDir, () => repairLocked(input, target, opts));
}

async function repairLocked(
  input: CrossLinkRepairInput,
  target: { cwd: string; wikiDir: string; git?: GitPort },
  opts: { authority: CallerAuthority },
): Promise<CrossLinkRepairResult> {
  const raw = await readPage(input.slug, target.wikiDir);
  if (!raw) return { status: "not-found", slug: input.slug };

  let source: string;
  let count: number;

  if (input.to !== null) {
    const map = await loadOrBuildRoutingMap(target.wikiDir);
    // Re-pointing at a Page that does not exist would move the dangling link,
    // not fix it.
    if (!map.pages.some((page) => page.title === input.to)) {
      return { status: "no-such-target", title: input.to };
    }
    const repointed = repointCrossLinkTitle(raw.source, input.from, input.to);
    if (repointed.repointed === 0) {
      return { status: "no-such-link", from: input.from };
    }
    // Bind so the re-pointed link carries the new target's id (ADR-0013).
    source = bindCrossLinkIds(repointed.body, map);
    count = repointed.repointed;
  } else {
    const unwrapped = unwrapCrossLink(raw.source, input.from);
    if (unwrapped.removed === 0) {
      return { status: "no-such-link", from: input.from };
    }
    source = unwrapped.body;
    count = unwrapped.removed;
  }

  const accepted = await prepare({
    intent: { kind: "link-rebind" },
    source,
    prior: raw.source,
    slug: input.slug,
    cwd: target.cwd,
    wikiDir: target.wikiDir,
    authority: opts.authority,
    git: target.git,
  });
  if (!accepted.ok) return { status: "invalid", errors: accepted.errors };

  await publish(accepted.page, {
    wikiDir: target.wikiDir,
    context: `crosslink repair "${input.slug}"`,
  });
  return { status: "repaired", count };
}
