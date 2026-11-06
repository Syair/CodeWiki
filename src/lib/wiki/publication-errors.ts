/**
 * The two ways a Publication write refuses once it has been judged, as
 * errors a writer throws out of its lock section: the Page on disk moved
 * under it ({@link PageRevisionConflict}), or a structural pass was refused
 * ({@link StructuralRefusal}). Either way nothing was written and nothing
 * persisted, and the message is authored for the person who asked, so both
 * are `conflict` refusals (`@/lib/outcome`) that every transport reports with
 * that message rather than as an internal error.
 *
 * A module of its own, apart from `publication.ts`, so that boundary need
 * not import Publication (and the drift capture behind it) into every route.
 */

import { OperationError } from "@/lib/outcome";
import { CONFIRM_FROM_THE_PAGE_THEN_RERUN } from "./checkout-refusal";
import type { PublicationRefusal } from "./publication";

/**
 * The Page on disk no longer holds the bytes a write was prepared against:
 * its prior moved, or, for a create at a slug the writer chose, a Page now
 * stands there. Thrown by every integrator (`publish`, the structural
 * commit) before anything is written: every judgment `prepare` made from
 * those bytes, Monotone capture's included, would be about a Page that no
 * longer exists, and a create would replace a Page nobody judged.
 */
export class PageRevisionConflict extends OperationError {
  constructor(
    readonly slug: string,
    kind: "moved" | "taken" = "moved",
  ) {
    super(
      "conflict",
      kind === "taken"
        ? `A Page already stands at "${slug}", where this write meant to create a new one, ` +
            `so writing would replace a Page nobody judged. Nothing was written.`
        : `Page "${slug}" changed on disk after this write read it, so what the write decided ` +
            `from that read no longer holds. Nothing was written.`,
    );
    this.name = "PageRevisionConflict";
  }
}

/**
 * A structural pass Publication refused (Refresh Areas, Consolidation, the
 * Category pass): nothing of it was written, and nothing persisted. Thrown
 * from inside the pass's lock section, so the section commits nothing, and
 * typed so a surface can tell this refusal, whose message is the remedy,
 * from a failure it can only report as internal.
 *
 * The message is every refused Page's reason, each led by its slug. For
 * `evidence-missing` it also says where to confirm: none of these passes
 * takes a Missing-evidence confirmation, since one answers a single Page's
 * refusal, so the human confirms on that Page and runs the pass again.
 */
export class StructuralRefusal extends OperationError {
  readonly code: PublicationRefusal["code"];
  constructor(readonly refusal: PublicationRefusal) {
    super(
      "conflict",
      refusal.errors.join("; ") +
        (refusal.code === "evidence-missing" ? ` ${CONFIRM_FROM_THE_PAGE_THEN_RERUN}` : ""),
    );
    this.name = "StructuralRefusal";
    this.code = refusal.code;
  }
}
