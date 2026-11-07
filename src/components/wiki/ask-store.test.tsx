import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  _resetAskConversation,
  cancelAskTurn,
  clearAskConversation,
  submitAskQuestion,
  useAskConversation,
} from "./ask-store";

type PendingRequest = {
  signal: AbortSignal;
  body: { question: string; transcript: unknown[] };
  resolve: (response: Response) => void;
  reject: (error: Error) => void;
};

const agent = { agentId: "claude", model: "", effort: "" };
let requests: PendingRequest[];

function answered(answer: string): Response {
  return Response.json({
    status: "answered",
    answer,
    pages: [],
    quotes: [],
    degraded: false,
    agent: { id: "claude", model: null },
  });
}

function begin(question: string) {
  let pending!: ReturnType<typeof submitAskQuestion>;
  act(() => {
    pending = submitAskQuestion({ question, agent });
  });
  return pending;
}

beforeEach(() => {
  _resetAskConversation();
  requests = [];
  // Keep cancellation and settlement separate: an aborted response may already
  // be in transit, and releasing it later reproduces the clear/start race.
  vi.stubGlobal("fetch", (_input: RequestInfo | URL, init?: RequestInit) =>
    new Promise<Response>((resolve, reject) => {
      requests.push({
        signal: init!.signal!,
        body: JSON.parse(String(init?.body)),
        resolve,
        reject,
      });
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Ask turn ownership", () => {
  it.each(["cancelled", "answered"] as const)(
    "keeps a replacement turn pending when a cleared turn is %s",
    async (settlement) => {
      const { result } = renderHook(useAskConversation);
      const first = begin("First question");
      act(clearAskConversation);
      expect(requests[0].signal.aborted).toBe(true);
      expect(result.current).toEqual({ exchanges: [], pending: false });

      const second = begin("Second question");
      const replacement = result.current;
      expect(replacement.pending).toBe(true);
      expect(requests[1].body.transcript).toEqual([]);

      await act(async () => {
        if (settlement === "cancelled") {
          requests[0].reject(new DOMException("Cancelled", "AbortError"));
        } else {
          requests[0].resolve(answered("First answer"));
        }
        await first;
      });

      // No stale publication, no release of the replacement, and no retry
      // instruction that would restore the cleared question into the input.
      expect(result.current).toBe(replacement);
      expect(await first).toEqual({ ok: true });
      expect(await begin("Third question")).toEqual({ ok: true });
      expect(requests).toHaveLength(2);

      await act(async () => {
        requests[1].resolve(answered("Second answer"));
        await second;
      });
      expect(result.current.pending).toBe(false);
      expect(result.current.exchanges).toMatchObject([
        { question: "Second question", answer: { answer: "Second answer" }, error: null },
      ]);
    },
  );

  it("forgets a cleared request even when no replacement has started", async () => {
    const { result } = renderHook(useAskConversation);
    const pending = begin("Discard this question");
    act(clearAskConversation);
    const cleared = result.current;
    await act(async () => {
      requests[0].reject(new DOMException("Cancelled", "AbortError"));
      await pending;
    });
    expect(result.current).toBe(cleared);
    expect(result.current).toEqual({ exchanges: [], pending: false });
    expect(await pending).toEqual({ ok: true });
  });

  it("returns an ordinary cancelled question for retry and keeps earlier answers", async () => {
    const { result } = renderHook(useAskConversation);
    const prior = begin("Prior question");
    await act(async () => {
      requests[0].resolve(answered("Prior answer"));
      await prior;
    });
    const earlier = result.current.exchanges[0];
    const pending = begin("  Retry this question  ");
    act(cancelAskTurn);
    expect(requests[1].signal.aborted).toBe(true);
    expect(result.current.pending).toBe(true);
    await act(async () => {
      requests[1].reject(new DOMException("Cancelled", "AbortError"));
      await pending;
    });
    expect(await pending).toEqual({ ok: false, question: "Retry this question" });
    expect(result.current).toEqual({ exchanges: [earlier], pending: false });
  });

  it("keeps an ordinary failure in the conversation and returns its question", async () => {
    const { result } = renderHook(useAskConversation);
    const pending = begin("Why?");
    await act(async () => {
      requests[0].resolve(Response.json({ error: "No current project" }, { status: 409 }));
      await pending;
    });
    expect(result.current.pending).toBe(false);
    expect(result.current.exchanges).toMatchObject([
      { question: "Why?", answer: null, error: "No current project" },
    ]);
    expect(await pending).toEqual({ ok: false, question: "Why?" });
  });

  it("keeps a successful answer already arriving when an ordinary cancellation occurs", async () => {
    const { result } = renderHook(useAskConversation);
    const pending = begin("Question");
    act(cancelAskTurn);
    await act(async () => {
      requests[0].resolve(answered("Answer already in transit"));
      await pending;
    });
    expect(await pending).toEqual({ ok: true });
    expect(result.current.pending).toBe(false);
    expect(result.current.exchanges[0].answer?.answer).toBe("Answer already in transit");
  });

  it("ignores blank and overlapping submissions without starting requests", async () => {
    const { result } = renderHook(useAskConversation);
    expect(await begin("   ")).toEqual({ ok: true });
    expect(requests).toHaveLength(0);
    const pending = begin("Question");
    expect(await begin("Another question")).toEqual({ ok: true });
    expect(requests).toHaveLength(1);
    expect(result.current.pending).toBe(true);
    await act(async () => {
      requests[0].resolve(answered("Answer"));
      await pending;
    });
  });
});
