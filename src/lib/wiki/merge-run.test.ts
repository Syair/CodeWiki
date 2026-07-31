import { describe, it, expect, vi } from "vitest";
import { createDeepSeekAgent, createFakeAgent } from "@/lib/agents";
import {
  joinableHandoffs,
  buildMergePrompt,
  mergeScoutProposals,
  DEFAULT_PAGE_BUDGET,
} from "./merge-run";
import type { ScoutResult } from "./scout-run";

const fence = (o: unknown) => "```json\n" + JSON.stringify(o) + "\n```";

const scout = (over: Partial<ScoutResult> = {}): ScoutResult => ({
  sliceId: "area:a",
  kind: "area",
  areaIds: ["a"],
  areaTitles: ["A"],
  nearbyPages: [],
  evidenceHash: "evidence-a",
  candidates: [],
  handoffs: [],
  ...over,
});

const cand = (title: string, gaps: string[] = []) => ({
  candidateId: `candidate:${title.toLowerCase().replace(/\s+/g, "-")}`,
  title,
  type: "flow" as const,
  purpose: "p",
  topic: "t",
  candidate_references: [],
  seed_gaps_addressed: gaps,
});

describe("joinableHandoffs", () => {
  it("matches an emitter and a consumer from different slices on the same key", () => {
    const scouts = [
      scout({ sliceId: "area:fe", handoffs: [{ direction: "consume", kind: "http", key: "POST /api/login" }] }),
      scout({ sliceId: "area:api", handoffs: [{ direction: "emit", kind: "http", key: "POST /api/login" }] }),
    ];
    const joins = joinableHandoffs(scouts);
    expect(joins).toHaveLength(1);
    expect(joins[0]).toMatchObject({
      key: "POST /api/login",
      emitters: ["area:api"],
      consumers: ["area:fe"],
    });
  });

  it("does not join a handoff reported by only one side", () => {
    const scouts = [
      scout({ sliceId: "area:api", handoffs: [{ direction: "emit", kind: "http", key: "GET /api/orphan" }] }),
    ];
    expect(joinableHandoffs(scouts)).toHaveLength(0);
  });

  it("does not join a slice talking to itself", () => {
    const scouts = [
      scout({
        sliceId: "area:x",
        handoffs: [
          { direction: "emit", kind: "event", key: "user.created" },
          { direction: "consume", kind: "event", key: "user.created" },
        ],
      }),
    ];
    expect(joinableHandoffs(scouts)).toHaveLength(0);
  });
});

describe("buildMergePrompt", () => {
  it("surfaces reported handoff joins and forbids inventing crossings", () => {
    const scouts = [
      scout({ sliceId: "area:fe", candidates: [cand("Login screen")], handoffs: [{ direction: "consume", kind: "http", key: "POST /api/login" }] }),
      scout({ sliceId: "area:api", candidates: [cand("Login endpoint")], handoffs: [{ direction: "emit", kind: "http", key: "POST /api/login" }] }),
    ];
    const p = buildMergePrompt({ scouts, existingTitles: ["Session model"], pageBudget: 8 });
    expect(p).toContain("POST /api/login");
    expect(p).toContain("never invent a crossing that was not reported");
    expect(p).toContain("Session model"); // existing page listed for dedup
  });

  it("carries scout references into merge with the exact allowed shapes", () => {
    const candidate = {
      ...cand("Login handling", ["src/auth/login.ts"]),
      candidate_references: [
        { kind: "file" as const, path: "src/auth/login.ts" },
        {
          kind: "symbol" as const,
          path: "src/auth/session.ts",
          symbol: "createSession",
        },
        {
          kind: "lines" as const,
          path: "src/auth/cookie.ts",
          lines: [12, 24] as [number, number],
        },
      ],
    };

    const prompt = buildMergePrompt({
      scouts: [scout({ candidates: [candidate] })],
      existingTitles: [],
      pageBudget: 8,
    });

    expect(prompt).toContain('"kind":"file","path":"src/auth/login.ts"');
    expect(prompt).toContain(
      '"kind":"symbol","path":"src/auth/session.ts","symbol":"createSession"',
    );
    expect(prompt).toContain(
      '"kind":"lines","path":"src/auth/cookie.ts","lines":[12,24]',
    );
    expect(prompt).toContain("Copy candidate_references from the scout candidates");
  });
});

describe("mergeScoutProposals", () => {
  it("returns the merged page set", async () => {
    const candidate = cand("Login handling");
    const agent = createFakeAgent({
      respond: fence({ pages: [{ title: "Login handling", type: "flow", purpose: "p", topic: "t", candidate_references: [], source_candidate_ids: [candidate.candidateId], source_handoff_keys: [] }] }),
    });
    const r = await mergeScoutProposals({
      scouts: [scout({ candidates: [candidate] })],
      existingTitles: [],
      agent,
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.pages).toHaveLength(1);
    expect(r.pages[0].title).toBe("Login handling");
  });

  it("invokes the agent with no repository access — merge input is self-contained", async () => {
    const candidate = cand("Login handling");
    const agent = createFakeAgent({
      respond: fence({ pages: [{ title: "Login handling", type: "flow", purpose: "p", topic: "t", candidate_references: [], source_candidate_ids: [candidate.candidateId], source_handoff_keys: [] }] }),
    });
    const r = await mergeScoutProposals({
      scouts: [scout({ candidates: [candidate] })],
      existingTitles: [],
      agent,
    });
    expect(r.ok).toBe(true);
    expect(agent.calls[0].opts.repositoryAccess).toEqual({ mode: "none" });
    expect(agent.calls[0].opts.attribution).toEqual({ stage: "merge" });
  });

  it("cannot call repository tools through a real API adapter (integration)", async () => {
    // A self-contained Planning merge over the DeepSeek adapter must produce
    // requests with no tools and no repository system instruction (COD-105).
    const candidate = cand("Login handling");
    const bodies: Record<string, unknown>[] = [];
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      const stdout = fence({
        pages: [
          {
            title: "Login handling",
            type: "flow",
            purpose: "p",
            topic: "t",
            candidate_references: [],
            source_candidate_ids: [candidate.candidateId],
            source_handoff_keys: [],
          },
        ],
      });
      return new Response(
        JSON.stringify({
          choices: [{ finish_reason: "stop", message: { role: "assistant", content: stdout } }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;
    const createTools = vi.fn(() => ({ execute: async () => "" }));
    const agent = createDeepSeekAgent({ apiKey: "key", fetchImpl, createTools });

    const r = await mergeScoutProposals({
      scouts: [scout({ candidates: [candidate] })],
      existingTitles: [],
      agent,
      cwd: "/repo",
    });

    expect(r.ok).toBe(true);
    expect(createTools).not.toHaveBeenCalled();
    expect(bodies.length).toBeGreaterThan(0);
    for (const body of bodies) {
      expect(body).not.toHaveProperty("tools");
      expect(body).not.toHaveProperty("tool_choice");
    }
  });

  it("spends no agent call and returns empty when there are no candidates", async () => {
    const agent = createFakeAgent({ respond: [] }); // would throw if invoked
    const r = await mergeScoutProposals({ scouts: [scout()], existingTitles: [], agent });
    expect(r).toEqual({ ok: true, pages: [], hiddenByDecisions: 0 });
    expect(agent.calls).toHaveLength(0);
  });

  it("caps output to the page budget even if the agent overshoots", async () => {
    const overshoot = Array.from({ length: DEFAULT_PAGE_BUDGET + 5 }, (_, i) => ({
      title: `Page ${i}`,
      type: "module" as const,
      purpose: "p",
      topic: "t",
      candidate_references: [],
      source_candidate_ids: ["candidate:x"],
      source_handoff_keys: [],
    }));
    const agent = createFakeAgent({ respond: fence({ pages: overshoot }) });
    const r = await mergeScoutProposals({
      scouts: [scout({ candidates: [cand("x")] })],
      existingTitles: [],
      agent,
      pageBudget: DEFAULT_PAGE_BUDGET,
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.pages).toHaveLength(DEFAULT_PAGE_BUDGET);
  });
});
