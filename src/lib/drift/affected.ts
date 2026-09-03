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
 */

import type { GitPort } from "@/lib/git";
import type { WikiTarget } from "@/lib/wiki/target";
import { sweepDrift } from "./sweep";
import type { RefStatus, RefDrift } from "./check";

export type AffectedPage = {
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
  | { ok: true; paths: string[]; pages: AffectedPage[] }
  | { ok: false; code: "no-git"; message: string };

export async function checkDriftForPaths(
  target: WikiTarget,
  paths?: string[],
  opts?: { git?: GitPort },
): Promise<CheckDriftResult> {
  const sweep = await sweepDrift({
    target,
    selection:
      paths && paths.length > 0 ? { kind: "citing", paths } : { kind: "dirty" },
    ...(opts?.git ? { git: opts.git } : {}),
  });
  if (!sweep.ok) return sweep;
  return {
    ok: true,
    paths: sweep.paths,
    pages: sweep.pages.map(({ id, slug, title, state, refs }) => ({
      id,
      slug,
      title,
      state,
      refs,
    })),
  };
}
