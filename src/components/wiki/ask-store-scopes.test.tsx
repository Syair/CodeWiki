import { afterEach, describe, expect, it, vi } from "vitest";
import { renderHook } from "@testing-library/react";
import {
  MEMBERSHIP_CHANGED_MESSAGE,
  _resetAskConversation,
  askScopeKey,
  cancelAskTurn,
  cancelAskTurnsWhere,
  clearAskConversation,
  submitAskQuestion,
  useAskConversation,
  type AskScope,
} from "./ask-store";

afterEach(() => {
  _resetAskConversation();
  vi.unstubAllGlobals();
});

const agent = { agentId: "deepseek", model: "", effort: "" };
const P1 = "01M9AS0000000000000000000A";
const P2 = "01M9AS0000000000000000000B";
const PAGE = "01M9AS000000000000000000PG";
const all: AskScope = { kind: "workspace", workspaceId: "w1", members: ["m1", "m2"], projectIds: null };
const subset: AskScope = { ...all, projectIds: [P2] };

function member(memberId: string, projectId: string) {
  return {
    memberId, projectId, name: memberId, search: "matched", gaps: [], pagesListed: 1, pagesRead: 1,
    matches: 1, passagesSent: 1, truncated: false,
  };
}

function answered(projectIds: string[], members = [member("m1", P1), member("m2", P2)]) {
  return {
    status: "answered",
    scope: { kind: "workspace", workspaceId: "w1" },
    agent: null,
    answer: "An answer.",
    pages: projectIds.map((projectId) => ({
      projectId, pageId: PAGE, slug: "billing", title: "Billing", url: `/p/${projectId}/wiki/billing--${PAGE}`,
    })),
    quotes: [],
    coverage: {
      members, limits: {}, filesAttempted: 0, scanBytesCharged: 0, toolCalls: 0, evidenceChars: 0,
      requests: 1, discardedReferences: 0, partial: false,
    },
  };
}

/** A fetch whose answers the test releases one by one; each request's body and signal kept. */
function heldFetch() {
  const calls: { body: Record<string, unknown>; signal: AbortSignal; release: (body: unknown) => void }[] = [];
  vi.stubGlobal("fetch", (_url: string, init: RequestInit) =>
    new Promise<Response>((resolve) => {
      calls.push({
        body: JSON.parse(String(init.body)) as Record<string, unknown>,
        signal: init.signal!,
        release: (body) => resolve(Response.json(body)),
      });
    }));
  return calls;
}

const conversation = (scope: AskScope) => renderHook(() => useAskConversation(scope)).result;

describe("scoped Ask conversations (COD-305)", () => {
  it("keys a Workspace scope by its id, its member list and its sorted selection", () => {
    expect(askScopeKey({ ...all, members: ["m2", "m1"] })).toBe(askScopeKey(all));
    expect(askScopeKey({ ...all, projectIds: [P2, P1] })).toBe(askScopeKey({ ...all, projectIds: [P1, P2] }));
    expect(askScopeKey(subset)).not.toBe(askScopeKey(all));
    expect(askScopeKey({ ...all, members: ["m1"] })).not.toBe(askScopeKey(all));
    expect(askScopeKey({ kind: "project", projectId: P1 })).not.toBe(askScopeKey({ kind: "project", projectId: P2 }));
  });

  it("sends a scope only its own turns, and keeps each scope's turns for its return", async () => {
    const calls = heldFetch();
    const first = submitAskQuestion({ question: "All members?", agent, scope: all });
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    calls[0]!.release(answered([P1]));
    await first;

    const second = submitAskQuestion({ question: "Only the second?", agent, scope: subset });
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    // A new scope starts empty: nothing of the other conversation is resent.
    expect(calls[1]!.body).toMatchObject({ scope: { kind: "workspace", workspaceId: "w1", projectIds: [P2] }, transcript: [] });
    calls[1]!.release(answered([P2]));
    await second;

    expect(conversation(all).current.exchanges.map((e) => e.question)).toEqual(["All members?"]);
    expect(conversation(subset).current.exchanges.map((e) => e.question)).toEqual(["Only the second?"]);

    const third = submitAskQuestion({ question: "And then?", agent, scope: all });
    await vi.waitFor(() => expect(calls).toHaveLength(3));
    // Back in the first scope, its own turn, with namespaced Page references, is the transcript.
    expect(calls[2]!.body.transcript).toEqual([
      { question: "All members?", answer: "An answer.", pages: [{ projectId: P1, pageId: PAGE }] },
    ]);
    expect(calls[2]!.body.scope).toEqual({ kind: "workspace", workspaceId: "w1" });
    calls[2]!.release(answered([P1]));
    await third;
  });

  it("drops a late answer to a superseded turn instead of applying it anywhere", async () => {
    const calls = heldFetch();
    const turn = submitAskQuestion({ question: "Slow?", agent, scope: subset });
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    // The reader moved to every member: the subset's turn is superseded.
    cancelAskTurnsWhere((scope) => askScopeKey(scope) !== askScopeKey(all));
    expect(calls[0]!.signal.aborted).toBe(true);
    // The server answers anyway, after the abort.
    calls[0]!.release(answered([P2]));
    expect(await turn).toEqual({ ok: false, question: "Slow?" });
    expect(conversation(subset).current).toMatchObject({ exchanges: [], pending: false });
    expect(conversation(all).current.exchanges).toEqual([]);
  });

  it("drops an answer that arrives after its conversation was cleared", async () => {
    const calls = heldFetch();
    const turn = submitAskQuestion({ question: "Cleared?", agent, scope: all });
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    clearAskConversation(all);
    calls[0]!.release(answered([P1]));
    await turn;
    expect(conversation(all).current.exchanges).toEqual([]);
  });

  it("stops only the scope it is asked to stop, and runs one turn per scope", async () => {
    const calls = heldFetch();
    const project: AskScope = { kind: "project", projectId: P1 };
    void submitAskQuestion({ question: "Project?", agent, scope: project });
    void submitAskQuestion({ question: "Workspace?", agent, scope: all });
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    // A second question in a pending scope is not sent.
    await submitAskQuestion({ question: "Again?", agent, scope: all });
    expect(calls).toHaveLength(2);

    cancelAskTurn(all);
    expect(calls[1]!.signal.aborted).toBe(true);
    expect(calls[0]!.signal.aborted).toBe(false);
    calls[0]!.release({ status: "answered", answer: "Fine.", pages: [], quotes: [], degraded: false, agent });
    await vi.waitFor(() => expect(conversation(project).current.pending).toBe(false));
    expect(conversation(project).current.exchanges).toMatchObject([{ question: "Project?", error: null }]);
  });

  it("sets aside an answer read under another member list", async () => {
    const calls = heldFetch();
    const turn = submitAskQuestion({ question: "Who joined?", agent, scope: all });
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    calls[0]!.release(answered([P1], [member("m1", P1), member("m2", P2), member("m3", "01M9AS0000000000000000000C")]));
    expect(await turn).toEqual({ ok: false, question: "Who joined?" });
    expect(conversation(all).current.exchanges).toMatchObject([{ answer: null, error: MEMBERSHIP_CHANGED_MESSAGE }]);
    // Set aside, it is no answered turn: the next question resends none of it.
    const next = submitAskQuestion({ question: "Again?", agent, scope: all });
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1]!.body.transcript).toEqual([]);
    calls[1]!.release(answered([P1]));
    await next;
  });

  it("freezes the context a turn was asked with, and never narrows the scope by it", async () => {
    const calls = heldFetch();
    const context = { projectId: P1, featureId: "01M9AS00000000000000000FEA", label: "Feature “Pay”" };
    const turn = submitAskQuestion({ question: "How?", agent, scope: all, context });
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]!.body.context).toEqual(context);
    expect(calls[0]!.body.scope).toEqual({ kind: "workspace", workspaceId: "w1" });
    calls[0]!.release(answered([P2]));
    await turn;
    expect(conversation(all).current.exchanges).toMatchObject([{ kind: "workspace", context }]);
  });
});
