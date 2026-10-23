/**
 * The Proposal backlog's status vocabulary and its legal transitions — the
 * pure, storage-free core of the state machine (COD-171, ADR-0038).
 *
 * ADR-0038 gives each status a meaning and, crucially, an answer to "may this
 * entry invoke an Agent?". Four writers move entries between them — the
 * Planning lifecycle on approval, the batch runner on start/finish/failure,
 * the read-time revalidation pass, and restart recovery — and each used to
 * assign a status directly. A status is not a decision, though: `ready` written
 * over a `generating` entry is recovery when the run really is gone and a lost
 * Page when it is not, and nothing in an assignment distinguishes the two.
 *
 * So the writers name a *transition* and this table decides whether it is
 * legal from where the entry actually is. `proposal-backlog.ts` applies them
 * under its write queue; the rules live here so the ADR-0038 table is
 * executable without a filesystem. Modelled on `outline-phase.ts`, which does
 * the same job for the run's own phases.
 */

export type ProposalBacklogStatus =
  | "ready"
  | "approved"
  | "generating"
  | "covered"
  | "stale"
  | "deferred"
  | "not-useful";

export const BACKLOG_STATUSES: readonly ProposalBacklogStatus[] = [
  "ready",
  "approved",
  "generating",
  "covered",
  "stale",
  "deferred",
  "not-useful",
];

/**
 * The named moves. Every backlog status change is one of these, and each says
 * who makes it:
 *
 *   - `approve`  — the user approved a reviewed proposal (Planning lifecycle).
 *   - `start`    — the batch runner claimed it and is about to invoke an Agent.
 *   - `complete` — its Page was written and published.
 *   - `fail`     — generation failed; the approval survives, so it may retry
 *                  inside the same authorization (ADR-0038 partial failures).
 *   - `stale`    — revalidation found the evidence it was scouted from changed.
 *   - `cover`    — revalidation found the work already done: every target file
 *                  is documented, or the wiki already holds the title.
 *   - `defer` / `dismiss` — a durable user decision now applies to it.
 *   - `reclaim`  — recovery: live truth says this is still a fresh gap, so an
 *                  entry stranded by a stopped process returns to review.
 */
export type ProposalTransition =
  | "approve"
  | "start"
  | "complete"
  | "fail"
  | "stale"
  | "cover"
  | "defer"
  | "dismiss"
  | "reclaim";

/**
 * The ADR-0038 legality table: `from` is the complete set of statuses the move
 * is legal from, `to` is where it lands.
 *
 * Two shapes of rule are worth reading closely, because they are the ones that
 * were unenforceable while writers assigned statuses directly:
 *
 * **The generation cycle is linear.** `approve → start → complete` with one
 * branch back (`fail` returns `generating` to `approved`, never to `ready` —
 * a failure inside an authorization does not need re-approving). `start` is
 * legal only from `approved`, so nothing reaches an Agent that a person did
 * not approve, and `complete`/`fail` are legal only from `generating`, so a
 * runner cannot report on an entry it never claimed.
 *
 * **A user decision and finished work outrank evidence churn.** `stale` is not
 * legal from `covered`, `deferred`, or `not-useful`: an unrelated edit to a
 * source file must not un-do a Page that exists or a call the user made.
 * `reclaim` *is* legal from all of them, because the decision expiring, or the
 * Page that filled the gap being deleted, is exactly what should return an
 * entry to review.
 */
export const TRANSITIONS: Record<
  ProposalTransition,
  { readonly from: readonly ProposalBacklogStatus[]; readonly to: ProposalBacklogStatus }
> = {
  approve: { from: ["ready"], to: "approved" },
  start: { from: ["approved"], to: "generating" },
  complete: { from: ["generating"], to: "covered" },
  fail: { from: ["generating"], to: "approved" },
  stale: { from: ["ready", "approved", "generating"], to: "stale" },
  cover: {
    from: ["ready", "approved", "generating", "stale", "deferred", "not-useful"],
    to: "covered",
  },
  defer: {
    from: ["ready", "approved", "generating", "stale", "covered", "not-useful"],
    to: "deferred",
  },
  dismiss: {
    from: ["ready", "approved", "generating", "stale", "covered", "deferred"],
    to: "not-useful",
  },
  reclaim: {
    from: ["approved", "generating", "covered", "stale", "deferred", "not-useful"],
    to: "ready",
  },
};

/** Whether `transition` may be applied to an entry currently in `from`. */
export function canApply(from: ProposalBacklogStatus, transition: ProposalTransition): boolean {
  return TRANSITIONS[transition].from.includes(from);
}

/** Where `transition` lands an entry currently in `from`, or null if illegal. */
export function applyTransition(
  from: ProposalBacklogStatus,
  transition: ProposalTransition,
): ProposalBacklogStatus | null {
  return canApply(from, transition) ? TRANSITIONS[transition].to : null;
}

/**
 * Whether an entry in this status may hold Agent capacity (ADR-0038's "may
 * invoke an Agent?" column). `approved` is the only status a run may pick up,
 * and `generating` the only one that is already holding capacity.
 */
export function mayInvokeAgent(status: ProposalBacklogStatus): boolean {
  return status === "approved" || status === "generating";
}
