/**
 * Applying an accepted repair — the write half of ADR-0028's Broken exit.
 *
 * Proposing lives in `drift/repair.ts` and is strictly read-only: it searches
 * the tree for where cited code went. Accepting one *writes a Page*, so it
 * belongs on this side of the boundary, behind **Publication** (ADR-0047) like
 * every other Page write. Keeping it here is also what stops `drift/` from
 * importing the publication module and re-forming the barrel → repair →
 * publication import cycle.
 */

import type { GitPort } from "@/lib/git";
import {
  ReferenceSchema,
  referenceAnchor,
  sameReference,
  type Reference,
} from "@/lib/wiki/page/schema";
import type { WikiTarget } from "@/lib/wiki/store/target";
import { joinPage, splitPage } from "@/lib/wiki/page/frontmatter";
import type { CallerAuthority } from "@/lib/wiki/publication/caller-authority";
import {
  checkoutRefusalFields,
  type CheckoutRemedyRefusal,
  type MissingEvidenceConfirmation,
} from "@/lib/wiki/placement/checkout-refusal";
import { readPage } from "@/lib/wiki/store/read";
import { withWikiWriteOrBusy } from "@/lib/wiki/store/write-lock";
import { prepare, publish } from "@/lib/wiki/publication/publication";
import { PageRevisionConflict, type PublicationRefusal } from "@/lib/wiki/publication/publication-errors";
import type { WriteOutcome } from "./refresh-failure";

/** Carry only evidence already persisted on the matched original anchor. */
function carryPersistedEvidence(anchor: Reference, persisted: Reference): Reference {
  if (anchor.kind !== persisted.kind) return anchor;
  if (anchor.kind === "symbol" && persisted.kind === "symbol") {
    return {
      ...anchor,
      ...(persisted.body_hash !== undefined ? { body_hash: persisted.body_hash } : {}),
      ...(persisted.signature_hash !== undefined
        ? { signature_hash: persisted.signature_hash }
        : {}),
    };
  }
  if (persisted.body_hash !== undefined) {
    return { ...anchor, body_hash: persisted.body_hash };
  }
  return anchor;
}

/**
 * What `/api/repair/apply` answers for an applied repair: `locatedAt` as
 * {@link ApplyRepairResult}'s `ok` gives it.
 */
export type RepairApplied = { ok: true; locatedAt?: string };

export type ApplyRepairResult =
  | {
      kind: "ok";
      /**
       * The Location commit stamped on the repaired Reference, in a Wiki
       * repository (ADR-0059:94); absent in the in-repo shape, which stamps
       * none.
       */
      locatedAt?: string;
    }
  | { kind: "busy"; message: string }
  | { kind: "not-found"; message: string }
  | { kind: "mismatch"; message: string }
  | { kind: "invalid"; message: string }
  /**
   * The code repository's checkout has to move before this repair's Location
   * stamp may land: Monotone capture (I6) would move the Page's evidence
   * backward, or a shallow clone cannot place it or check `code.root`. For
   * `evidence-missing`, a human answers with a Missing-evidence confirmation.
   */
  | ({ kind: "needs-checkout-remedy" } & CheckoutRemedyRefusal)
  /** The caller's authority may not repair an anchor (ADR-0059:100). */
  | { kind: "forbidden"; message: string }
  /**
   * The Location commit could not be stamped: HEAD is off the trunk's line
   * (I2), the trunk or the wiki's layout is misconfigured, or git could not
   * answer and a retry may.
   */
  | {
      kind: "refused";
      code: "off-trunk" | "configuration" | "anchor-unavailable";
      message: string;
    };

/**
 * A repair result's outcome class and its one wording, which every surface
 * reports it by. Exhaustive, so a new kind fails the build here instead of
 * reading as another's. A replacement that is not a Reference is the
 * caller's to fix; a stale proposal, a Checkout refusal and an unstampable
 * Location commit are the Page or checkout refusing a well-formed request.
 */
export function repairApplyOutcome(result: ApplyRepairResult): WriteOutcome {
  switch (result.kind) {
    case "ok":
      return {
        outcome: "ok",
        message:
          result.locatedAt === undefined
            ? "Repaired the Reference."
            : `Repaired the Reference, located at ${result.locatedAt}.`,
      };
    case "not-found":
      return { outcome: "not-found", message: result.message };
    case "busy":
      return { outcome: "busy", message: result.message };
    case "invalid":
      return { outcome: "bad-request", message: result.message };
    case "forbidden":
      return { outcome: "forbidden", message: result.message };
    case "needs-checkout-remedy":
      return {
        outcome: "conflict",
        message: result.message,
        refusal: checkoutRefusalFields(result),
      };
    case "mismatch":
    case "refused":
      return { outcome: "conflict", message: result.message };
    default: {
      const unhandled: never = result;
      throw new Error(`Unclassified repair result: ${JSON.stringify(unhandled)}`);
    }
  }
}

export type ApplyRepairOptions = {
  /**
   * Who the repair acts for. Required, so an omitted authority cannot become
   * a privileged one: an Unattended run is refused in either shape, since
   * choosing among a repair's ranked proposals is a human's call (ADR-0059).
   */
  authority: CallerAuthority;
  /**
   * A human's Missing-evidence confirmation, re-sent exactly as an
   * `evidence-missing` refusal of this repair gave it (ADR-0059). Checked
   * by Publication against this repair's own placement; never persisted.
   */
  confirmation?: MissingEvidenceConfirmation;
  /** How long to wait for the strict wiki lock before returning `busy`. */
  lockWaitMs?: number;
  /** Injectable git + clock (tests). */
  git?: GitPort;
  now?: () => Date;
};

/**
 * A Publication refusal as the repair surface reports it. Every code maps to
 * exactly one kind, so {@link repairApplyOutcome} is exhaustive and no
 * refusal can fall through to an `ok`.
 */
function refusedRepair(refused: PublicationRefusal): ApplyRepairResult {
  const message = refused.errors.join(" ");
  switch (refused.code) {
    case "checkout-behind":
    case "shallow-history":
    case "evidence-missing":
      // Publication attaches the Checkout remedy to exactly these codes. A
      // code without one has nothing a person could act on, so it fails
      // loudly instead of being reported as something else.
      if (!refused.refusal) {
        throw new Error(`Publication refused a repair "${refused.code}" with no Checkout remedy: ${message}`);
      }
      return { kind: "needs-checkout-remedy", ...refused.refusal };
    case "forbidden":
      return { kind: "forbidden", message };
    case "off-trunk":
    case "configuration":
    case "anchor-unavailable":
      return { kind: "refused", code: refused.code, message };
    case "invalid":
    // Unreachable: only an Unattended write is held to clean cited paths, and
    // an Unattended repair is forbidden first. Reported as the caller's to fix.
    case "unclean-source":
      return { kind: "invalid", message };
  }
}

/**
 * Replace one Reference's anchor in a page's frontmatter and rewrite the page
 * atomically. `original` must still match what's on disk at `refIndex` — the
 * page may have been regenerated since the proposal was made.
 *
 * Mutates the raw frontmatter object (not the validated twin) so keys outside
 * the schema survive, mirroring how capture writes hashes.
 *
 * Unlike ordinary page writes, a repair may be safely retried by its human
 * caller. It therefore uses the strict lock rather than `withWikiWrite`'s
 * busy-lock fallback: proceeding unlocked would put the proposal check before
 * a concurrent write and permit this stale repair to overwrite it.
 *
 * Where the Page lives decides what else the repair does, and Publication
 * derives that, not this caller (ADR-0059:94): in a Wiki repository the
 * repaired Reference is stamped with a Location commit, after the trunk
 * checks an anchor gets, so it may be refused for the checkout's sake; in the
 * in-repo shape nothing is stamped or checked.
 */
export async function applyRepair(
  slug: string,
  refIndex: number,
  original: Reference,
  replacement: Reference,
  target: WikiTarget,
  opts: ApplyRepairOptions,
): Promise<ApplyRepairResult> {
  const { cwd, wikiDir } = target;
  const parsed = ReferenceSchema.safeParse(replacement);
  if (!parsed.success) {
    return { kind: "invalid", message: "Replacement is not a valid Reference." };
  }

  const locked = await withWikiWriteOrBusy<ApplyRepairResult>(
    wikiDir,
    async () => {
      // The page must be captured only after the lock is held. A proposal may
      // have waited behind refresh/generation, so any pre-lock read is stale by
      // definition and cannot safely authorize an overwrite.
      const raw = await readPage(slug, wikiDir);
      const page = raw ? splitPage(raw.source) : null;
      if (!raw || !page) {
        return {
          kind: "not-found",
          message: `Page "${slug}" not found or unparseable.`,
        };
      }

      const refs = page.frontmatter.references;
      if (refIndex < 0 || refIndex >= refs.length) {
        return { kind: "mismatch", message: "Reference index is out of range." };
      }
      if (!sameReference(refs[refIndex], original)) {
        return {
          kind: "mismatch",
          message: "The page changed since this repair was proposed — re-check drift.",
        };
      }

      const rawRefs = page.data.references as Record<string, unknown>[];
      const anchor = rawRefs[refIndex];
      for (const key of [
        "kind",
        "path",
        "symbol",
        "lines",
        "body_hash",
        "signature_hash",
      ]) {
        delete anchor[key];
      }
      const trustedReplacement = carryPersistedEvidence(
        // Drop all proposal/wire evidence before resolving the replacement.
        referenceAnchor(parsed.data),
        refs[refIndex],
      );
      Object.assign(anchor, trustedReplacement);

      // Publication carries the attested evidence through untouched: this
      // re-anchors one Reference, so it captures nothing, advances no
      // Freshness anchor, and asserts no new attestation (ADR-0047). A
      // `located_at` already on the Reference rides along too (the deletion
      // list above leaves it), for Publication to replace with a Location
      // commit in a Wiki repository or carry in-repo. Its policy also owns
      // the awaited map rebuild — a repair changes the materialized
      // byFile/bySymbol indexes, so `ok` must mean both the Page and its
      // routing contract were published under this same lock.
      const accepted = await prepare({
        intent: { kind: "repair-anchor", refIndex },
        source: joinPage(page.data, page.body),
        // Read above, under this lock: Monotone capture judges the Location
        // stamp against these bytes, and publish()'s revision check holds.
        prior: raw.source,
        cwd,
        wikiDir,
        slug,
        authority: opts.authority,
        ...(opts.confirmation ? { confirmation: opts.confirmation } : {}),
        ...(opts.git ? { git: opts.git } : {}),
        ...(opts.now ? { now: opts.now } : {}),
      });
      if (!accepted.ok) return refusedRepair(accepted);
      try {
        await publish(accepted.page, { wikiDir, context: "drift repair" });
      } catch (error) {
        // Every CodeWiki writer waits on this lock, so only something outside
        // CodeWiki (an editor) can have moved the Page since it was read. The
        // proposal was judged against bytes that no longer stand; nothing was
        // written, and the reader re-checks as for any stale proposal.
        if (error instanceof PageRevisionConflict) {
          return { kind: "mismatch", message: `${error.message} Re-check drift.` };
        }
        throw error;
      }
      const { locatedAt } = accepted.page;
      return locatedAt === null ? { kind: "ok" } : { kind: "ok", locatedAt };
    },
    { waitMs: opts.lockWaitMs },
  );

  return locked.ok
    ? locked.value
    : { kind: "busy", message: "The wiki is busy — retry the repair." };
}
