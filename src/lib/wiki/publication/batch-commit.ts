/**
 * Land several Pages, each decided under one strict lock, as one Publication
 * transaction with one Routing map rebuild. Expensive Agent work and
 * validation happen before this seam; only the short decide-and-write tail is
 * serialized.
 */

import {
  openWikiTransaction,
  type PreparedPage,
  type WikiTransaction,
  type WrittenPage,
} from "./publication";
import { reportRoutingMapRebuildFailure } from "@/lib/wiki/store/routing-map";
import { withPreparedWikiWrite, withWikiWriteOrBusy } from "@/lib/wiki/store/write-lock";

/** A member's accepted Page, for the batch to land. */
export type WikiBatchWrite<T> = {
  page: PreparedPage;
  /** The member's outcome once its Page is on disk. */
  landed: (written: WrittenPage) => T | Promise<T>;
  /** Told when landing the Page failed, before the failure is recorded. */
  failed?: (error: unknown) => void | Promise<void>;
};

/** What a member decided under the batch's lock: a Page to land, or an outcome with nothing to write. */
export type WikiBatchDecision<T> = WikiBatchWrite<T> | { page: null; value: T };

/**
 * One member of a batch. It runs under the batch's lock and may re-read what
 * it decides from (a revision, the source it cites) and prepare there, but it
 * writes nothing itself: the Page it hands back lands through the batch's
 * transaction.
 */
type WikiBatchMember<T> = () => Promise<WikiBatchDecision<T>>;

export type WikiBatchMemberResult<T> =
  | { ok: true; value: T; changed: boolean }
  | { ok: false; error: unknown };

type WikiBatchAfterMembers<T> = (context: {
  wikiDir: string;
  results: readonly WikiBatchMemberResult<T>[];
  /**
   * The batch's transaction, for what the hook lands after the members (a
   * reconciliation, or the rollback of one): it shares the batch's one
   * rebuild.
   */
  transaction: WikiTransaction;
}) => Promise<void>;

type WikiBatchCommitResult<T> =
  | { ok: false; reason: "busy" }
  | { ok: false; reason: "hook-error"; error: unknown }
  | { ok: true; results: WikiBatchMemberResult<T>[] };

/**
 * Each member lands in a flush of its own, so one refused or failed Page does
 * not keep its valid siblings off disk. The one rebuild after them covers
 * every Page that landed, under the policy their rows decide: best-effort for
 * the generation and refresh members batches carry, since the Pages are the
 * source of truth and a failed cache write must not turn landed work into a
 * failed batch.
 */
export async function commitWikiBatch<T>(
  wikiDir: string,
  members: readonly WikiBatchMember<T>[],
  opts: { afterMembers?: WikiBatchAfterMembers<T>; keepPending?: boolean } = {},
): Promise<WikiBatchCommitResult<T>> {
  if (members.length === 0) return { ok: true, results: [] };

  const acquire = opts.keepPending ? withPreparedWikiWrite : withWikiWriteOrBusy;
  const locked = await acquire<WikiBatchCommitResult<T>>(wikiDir, async () => {
    const transaction = openWikiTransaction(wikiDir, { context: "batch commit" });
    const results: WikiBatchMemberResult<T>[] = [];
    let landedAny = false;
    for (const member of members) {
      const { result, landed } = await land(member, transaction);
      results.push(result);
      landedAny ||= landed;
    }
    if (!landedAny) return { ok: true, results };

    if (opts.afterMembers) {
      try {
        await opts.afterMembers({ wikiDir, results, transaction });
      } catch (error) {
        // What landed, the hook's own rollback included, still gets its
        // rebuild; the hook's failure is the batch's outcome either way.
        await transaction.commit().catch((rebuildError: unknown) => {
          reportRoutingMapRebuildFailure("batch commit", rebuildError);
        });
        return { ok: false, reason: "hook-error", error };
      }
    }

    await transaction.commit();
    return { ok: true, results };
  });

  return locked.ok ? locked.value : locked;
}

/** Run one member and land its Page; `landed` says whether a file changed. */
async function land<T>(
  member: WikiBatchMember<T>,
  transaction: WikiTransaction,
): Promise<{ result: WikiBatchMemberResult<T>; landed: boolean }> {
  let decision: WikiBatchDecision<T>;
  try {
    decision = await member();
  } catch (error) {
    return { result: { ok: false, error }, landed: false };
  }
  if (decision.page === null) {
    return { result: { ok: true, value: decision.value, changed: false }, landed: false };
  }
  let written: WrittenPage;
  try {
    transaction.write(decision.page);
    [written] = (await transaction.flush()).written;
  } catch (error) {
    await decision.failed?.(error);
    return { result: { ok: false, error }, landed: false };
  }
  try {
    return { result: { ok: true, value: await decision.landed(written), changed: true }, landed: true };
  } catch (error) {
    return { result: { ok: false, error }, landed: true };
  }
}

export type CommitWikiBatch = typeof commitWikiBatch;
