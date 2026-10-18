/**
 * The ADR-0038 legality table, executable (COD-171).
 *
 * Every cell of the machine is asserted here rather than described in prose,
 * because the rules that matter are the *illegal* ones — the moves that were
 * possible while every writer assigned a status directly.
 */
import { describe, expect, it } from "vitest";
import {
  applyTransition,
  BACKLOG_STATUSES,
  canApply,
  mayInvokeAgent,
  TRANSITIONS,
  type ProposalBacklogStatus,
  type ProposalTransition,
} from "./proposal-status";

/** The complete table, as `transition: from -> to` rows. */
const TABLE: Record<ProposalTransition, Partial<Record<ProposalBacklogStatus, ProposalBacklogStatus>>> = {
  approve: { ready: "approved" },
  start: { approved: "generating" },
  complete: { generating: "covered" },
  fail: { generating: "approved" },
  stale: { ready: "stale", approved: "stale", generating: "stale" },
  cover: {
    ready: "covered",
    approved: "covered",
    generating: "covered",
    stale: "covered",
    deferred: "covered",
    "not-useful": "covered",
  },
  defer: {
    ready: "deferred",
    approved: "deferred",
    generating: "deferred",
    stale: "deferred",
    covered: "deferred",
    "not-useful": "deferred",
  },
  dismiss: {
    ready: "not-useful",
    approved: "not-useful",
    generating: "not-useful",
    stale: "not-useful",
    covered: "not-useful",
    deferred: "not-useful",
  },
  reclaim: {
    approved: "ready",
    generating: "ready",
    covered: "ready",
    stale: "ready",
    deferred: "ready",
    "not-useful": "ready",
  },
};

const transitions = Object.keys(TRANSITIONS) as ProposalTransition[];

describe("the transition table", () => {
  it("lands every legal move where the table says, and refuses every other", () => {
    for (const transition of transitions) {
      for (const from of BACKLOG_STATUSES) {
        expect([transition, from, applyTransition(from, transition)]).toEqual([
          transition,
          from,
          TABLE[transition][from] ?? null,
        ]);
      }
    }
  });

  it("covers exactly the transitions the machine defines", () => {
    expect(transitions.sort()).toEqual(
      (Object.keys(TABLE) as ProposalTransition[]).sort(),
    );
  });
});

describe("what the illegal cells protect", () => {
  it("lets nothing reach an Agent that was not approved first", () => {
    const reachesAgent = BACKLOG_STATUSES.filter((status) => canApply(status, "start"));
    expect(reachesAgent).toEqual(["approved"]);
    expect(BACKLOG_STATUSES.filter(mayInvokeAgent)).toEqual(["approved", "generating"]);
  });

  it("lets a runner report only on an entry it claimed", () => {
    for (const status of BACKLOG_STATUSES) {
      const owned = status === "generating";
      expect(canApply(status, "complete")).toBe(owned);
      expect(canApply(status, "fail")).toBe(owned);
    }
  });

  it("keeps a failed Page inside its authorization instead of re-queuing it", () => {
    // ADR-0038: a member that fails does not roll back siblings and does not
    // need re-approving; it may retry against the same remaining budgets.
    expect(applyTransition("generating", "fail")).toBe("approved");
  });

  it("does not let source churn undo finished work or a user decision", () => {
    expect(canApply("covered", "stale")).toBe(false);
    expect(canApply("deferred", "stale")).toBe(false);
    expect(canApply("not-useful", "stale")).toBe(false);
    // Recovery still reaches them: a decision can expire and a Page can be
    // deleted, and either returns the proposal to review.
    expect(applyTransition("deferred", "reclaim")).toBe("ready");
    expect(applyTransition("covered", "reclaim")).toBe("ready");
  });

  it("has no move that re-enters ready from ready, or approves twice", () => {
    expect(canApply("ready", "reclaim")).toBe(false);
    expect(canApply("approved", "approve")).toBe(false);
    expect(canApply("generating", "start")).toBe(false);
  });
});
