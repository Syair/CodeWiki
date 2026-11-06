/**
 * "What did my edits affect?" — the drift-repair primitive (ADR-0028).
 *
 * Given a set of source paths (or, by default, the files dirty against HEAD),
 * find every wiki page whose References cite one of them and roll each up
 * through the standard drift pipeline. This is the read the repairing agent
 * composes with `get_page` → rewrite → `save_page`: it answers *which pages*
 * and *which references*, with the same fresh/stale/broken verdicts the
 * reader's banners use.
 *
 * The selection, the narrowing, and the sweep all live in `sweep.ts` (COD-170);
 * what stays here is the Live endpoint's payload shape, which is a published
 * contract and deliberately narrower than a dashboard row.
 *
 * A Page this checkout cannot judge at all (every selected Reference Checkout
 * behind, ADR-0059) is counted, not listed: its evidence is newer than the
 * working tree, so listing it as affected would report the age of the
 * checkout as drift. A Page with only some References behind stays listed,
 * with the state every other surface shows for it.
 */

import type { GitPort } from "@/lib/git";
import type { EvidencePlacement } from "@/lib/wiki/placement/evidence-placement";
import type { WikiTarget } from "@/lib/wiki/store/target";
import { sweepDrift } from "./sweep";
import type { RefStatus, RefDrift } from "@/lib/drift/check";

type AffectedPage = {
  /** Immutable page id — the handle a repair passes to save_page. */
  id: string | null;
  slug: string;
  title: string;
  /** Whole-page roll-up, same rule as the reader's banner. */
  state: RefStatus;
  /** Every reference of the page, each with its own verdict + reason. */
  refs: RefDrift[];
};

export type CheckDriftResult =
  | {
      ok: true;
      paths: string[];
      pages: AffectedPage[];
      /** Pages citing the paths whose every selected Reference is Checkout behind. */
      checkoutBehind: number;
    }
  | { ok: false; code: "no-git"; message: string };

/** Every selected Reference was left uncompared because the checkout is behind. */
function whollyBehind(refs: readonly RefDrift[]): boolean {
  return (
    refs.length > 0 && refs.every((ref) => ref.notCompared?.cause === "checkout-behind")
  );
}

export async function checkDriftForPaths(
  target: WikiTarget,
  paths?: string[],
  /** `placement`: sweepDrift's seam, for a test that fixes the clone. */
  opts?: { git?: GitPort; placement?: EvidencePlacement },
): Promise<CheckDriftResult> {
  const sweep = await sweepDrift({
    target,
    selection:
      paths && paths.length > 0 ? { kind: "citing", paths } : { kind: "dirty" },
    ...(opts?.git ? { git: opts.git } : {}),
    ...(opts?.placement ? { placement: opts.placement } : {}),
  });
  if (!sweep.ok) return sweep;
  const listed = sweep.pages.filter((page) => !whollyBehind(page.refs));
  return {
    ok: true,
    paths: sweep.paths,
    pages: listed.map(({ id, slug, title, state, refs }) => ({
      id,
      slug,
      title,
      state,
      refs,
    })),
    checkoutBehind: sweep.pages.length - listed.length,
  };
}
