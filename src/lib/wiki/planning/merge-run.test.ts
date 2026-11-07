import { describe, it, expect, vi } from "vitest";
import { createDeepSeekAgent } from "@/lib/agents/deepseek";
import {
  buildMergePrompt,
  mergeScoutProposals,
  MAX_SEMANTIC_COMPONENTS,
} from "./merge-run";
import { DEFAULT_PAGE_BUDGET } from "./planning-contract";
import { planMerge } from "./merge-plan";
import type { ScoutResult } from "./scout-schema";
import { createFakeAgent } from "@/test/agents";
import { AGENTS } from "@/lib/agents/catalog";

/** The catalog's DeepSeek facts, as resolution hands them to the adapter. */
const DEEPSEEK_API = AGENTS.find((entry) => entry.id === "deepseek")!.api!;
const DEEPSEEK = { api: DEEPSEEK_API, model: DEEPSEEK_API.defaultModel };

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

const cand = (title: string, gaps: string[] = [], id?: string) => ({
  candidateId: id ?? `candidate:${title.toLowerCase().replace(/\s+/g, "-")}`,
  title,
  type: "flow" as const,
  purpose: "p",
  topic: "t",
  candidate_references: [],
  seed_gaps_addressed: gaps,
});

/** Two same-type candidates sharing a gap under different titles — the
 * canonical "one ambiguous alias" fixture. */
const aliasScouts = () => [
  scout({
    sliceId: "area:a",
    candidates: [cand("Login handling", ["src/auth/login.ts"], "candidate:a1")],
  }),
  scout({
    sliceId: "area:b",
    areaIds: ["b"],
    areaTitles: ["B"],
    evidenceHash: "evidence-b",
    candidates: [cand("Login processing", ["src/auth/login.ts"], "candidate:b1")],
  }),
];

/** The exact Handoff joins a merge plan carries for these Scouts. */
function joinsOf(scouts: ScoutResult[]) {
  const planned = planMerge({ scouts });
  expect(planned.ok).toBe(true);
  return planned.ok ? planned.plan.joins : [];
}

describe("Handoff joins in the merge plan", () => {
  it("matches an emitter and a consumer from different slices on the same key", () => {
    const scouts = [
      scout({ sliceId: "area:fe", handoffs: [{ direction: "consume", kind: "http", key: "POST /api/login" }] }),
      scout({ sliceId: "area:api", handoffs: [{ direction: "emit", kind: "http", key: "POST /api/login" }] }),
    ];
    const joins = joinsOf(scouts);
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
    expect(joinsOf(scouts)).toHaveLength(0);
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
    expect(joinsOf(scouts)).toHaveLength(0);
  });
});

describe("buildMergePrompt", () => {
  it("sends only ambiguous components, resolved context, and the invention ban", () => {
    const scouts = [
      ...aliasScouts(),
      scout({
        sliceId: "area:solo",
        evidenceHash: "evidence-s",
        candidates: [cand("Session model internals", ["src/session.ts"], "candidate:solo")],
      }),
    ];
    const planned = planMerge({ scouts });
    if (!planned.ok) throw new Error("plan failed");
    const p = buildMergePrompt({
      components: planned.plan.components,
      resolvedTitles: planned.plan.resolved.map((d) => d.title),
      existingTitles: ["Existing page"],
      pageBudget: 8,
    });
    // Ambiguous alias pair is present…
    expect(p).toContain("candidate:a1");
    expect(p).toContain("candidate:b1");
    expect(p).toContain("possible duplicates");
    // …the mechanically-resolved candidate is context only, not re-sent.
    expect(p).not.toContain("candidate:solo");
    expect(p).toContain("Session model internals"); // resolved title listed
    expect(p).toContain("Existing page");
    expect(p).toContain("never invent a reference");
  });

  it("renders a handoff component with its join and forbids invented crossings", () => {
    const scouts = [
      scout({
        sliceId: "area:fe",
        candidates: [cand("Login screen", [], "candidate:fe1")],
        handoffs: [{ direction: "consume", kind: "http", key: "POST /api/login" }],
      }),
      scout({
        sliceId: "area:api",
        evidenceHash: "evidence-api",
        candidates: [cand("Login endpoint", [], "candidate:api1")],
        handoffs: [{ direction: "emit", kind: "http", key: "POST /api/login" }],
      }),
    ];
    const planned = planMerge({ scouts });
    if (!planned.ok) throw new Error("plan failed");
    const p = buildMergePrompt({
      components: planned.plan.components,
      resolvedTitles: planned.plan.resolved.map((d) => d.title),
      existingTitles: [],
      pageBudget: 8,
    });
    expect(p).toContain("POST /api/login");
    expect(p).toContain("never invent a crossing that was not reported");
    expect(p).toContain('"kind": "file", "path": "src/x.ts"'); // allowed shapes
  });
  it("labels each component's reference namespace explicitly", () => {
    const maintenanceRefs = [
      { kind: "file" as const, path: "backend/app/cache/postgres/maintenance.py" },
      { kind: "file" as const, path: "backend/app/cache/postgres/score_history_store.py" },
    ];
    const historyRefs = [{ kind: "file" as const, path: "backend/app/cache/postgres/store.py" }];
    const scouts = [
      scout({
        sliceId: "area:maintenance",
        candidates: [
          {
            ...cand("Cache maintenance", ["gap:maintenance"], "candidate:maintenance-a"),
            candidate_references: maintenanceRefs,
          },
          {
            ...cand("Cache maintenance details", ["gap:maintenance"], "candidate:maintenance-b"),
            candidate_references: maintenanceRefs,
          },
        ],
      }),
      scout({
        sliceId: "area:history",
        evidenceHash: "evidence-history",
        candidates: [
          {
            ...cand("Cache history", ["gap:history"], "candidate:history-a"),
            candidate_references: historyRefs,
          },
          {
            ...cand("Cache history details", ["gap:history"], "candidate:history-b"),
            candidate_references: historyRefs,
          },
        ],
      }),
    ];
    const planned = planMerge({ scouts });
    if (!planned.ok) throw new Error("plan failed");
    const p = buildMergePrompt({
      components: planned.plan.components,
      resolvedTitles: [],
      existingTitles: [],
      pageBudget: 8,
    });

    expect(p).toContain("Each Component is a separate evidence namespace");
    expect(p).toContain("A reference copied from another Component is invalid");
    expect(p).toContain("Allowed candidate_references for candidate:maintenance-a");
    expect(p).toContain("Allowed candidate_references for candidate:history-a");
    expect(p).toContain("backend/app/cache/postgres/maintenance.py");
    expect(p).toContain("backend/app/cache/postgres/score_history_store.py");
  });
});

describe("mergeScoutProposals", () => {
  it("merges exact evidence with zero Agent calls", async () => {
    // Two scouts proposed the exact same page (type + normalized title) and a
    // third proposed something unrelated — all exact, no Agent needed.
    const agent = createFakeAgent({ respond: [] }); // would throw if invoked
    const r = await mergeScoutProposals({
      cwd: process.cwd(),
      scouts: [
        scout({
          sliceId: "area:a",
          candidates: [cand("Login handling", ["src/a.ts"], "candidate:a1")],
        }),
        scout({
          sliceId: "area:b",
          evidenceHash: "evidence-b",
          candidates: [cand("login  handling", ["src/b.ts"], "candidate:b1")],
        }),
        scout({
          sliceId: "area:c",
          evidenceHash: "evidence-c",
          candidates: [cand("Session storage", ["src/c.ts"], "candidate:c1")],
        }),
      ],
      existingTitles: [],
      agent,
    });
    expect(agent.calls).toHaveLength(0);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.pages.map((p) => p.title).sort()).toEqual([
      "Login handling",
      "Session storage",
    ]);
  });

  it("produces byte-identical output across repeated exact runs", async () => {
    const run = () =>
      mergeScoutProposals({
        cwd: process.cwd(),
        scouts: [
          scout({
            sliceId: "area:a",
            candidates: [
              cand("Login handling", ["src/a.ts", "src/a2.ts"], "candidate:a1"),
              cand("Token refresh", ["src/t.ts"], "candidate:a2"),
            ],
          }),
        ],
        existingTitles: [],
        agent: createFakeAgent({ respond: [] }),
      });
    expect(JSON.stringify(await run())).toBe(JSON.stringify(await run()));
  });

  it("fails loudly on colliding candidate identity instead of accepting it", async () => {
    const agent = createFakeAgent({ respond: [] });
    const r = await mergeScoutProposals({
      cwd: process.cwd(),
      scouts: [
        scout({ sliceId: "area:a", candidates: [cand("One", [], "candidate:dup")] }),
        scout({
          sliceId: "area:b",
          evidenceHash: "evidence-b",
          candidates: [cand("Two", [], "candidate:dup")],
        }),
      ],
      existingTitles: [],
      agent,
    });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error).toMatch(/Duplicate candidate id/);
    expect(agent.calls).toHaveLength(0);
  });

  it("sends one no-tools call for an ambiguous alias, isolated from exact work", async () => {
    const scouts = [
      ...aliasScouts(),
      scout({
        sliceId: "area:solo",
        evidenceHash: "evidence-s",
        candidates: [cand("Session model internals", ["src/session.ts"], "candidate:solo")],
      }),
    ];
    const agent = createFakeAgent({
      respond: fence({
        pages: [
          {
            title: "Login handling",
            type: "flow",
            purpose: "merged",
            topic: "t",
            candidate_references: [],
            source_candidate_ids: ["candidate:a1", "candidate:b1"],
            source_handoff_keys: [],
          },
        ],
      }),
    });
    const r = await mergeScoutProposals({ cwd: process.cwd(), scouts, existingTitles: [], agent });
    expect(agent.calls).toHaveLength(1);
    expect(agent.calls[0].opts.repositoryAccess).toEqual({ mode: "none" });
    expect(agent.calls[0].opts.attribution).toEqual({ stage: "merge" });
    // The exact candidate never entered the prompt; the result carries both
    // the mechanical page and the semantic merge.
    expect(agent.calls[0].prompt).not.toContain("candidate:solo");
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.pages.map((p) => p.title).sort()).toEqual([
      "Login handling",
      "Session model internals",
    ]);
  });

  it("lets the semantic pass join a reported handoff into one cross-Area Flow", async () => {
    const scouts = [
      scout({
        sliceId: "area:fe",
        candidates: [cand("Login screen", [], "candidate:fe1")],
        handoffs: [{ direction: "consume", kind: "http", key: "POST /api/login" }],
      }),
      scout({
        sliceId: "area:api",
        evidenceHash: "evidence-api",
        candidates: [cand("Login endpoint", [], "candidate:api1")],
        handoffs: [{ direction: "emit", kind: "http", key: "POST /api/login" }],
      }),
    ];
    const agent = createFakeAgent({
      respond: fence({
        pages: [
          {
            title: "Login journey",
            type: "flow",
            purpose: "cross-area",
            topic: "t",
            candidate_references: [],
            source_candidate_ids: [],
            source_handoff_keys: ["POST /api/login"],
          },
        ],
      }),
    });
    const r = await mergeScoutProposals({ cwd: process.cwd(), scouts, existingTitles: [], agent });
    expect(agent.calls).toHaveLength(1);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.pages.map((p) => p.title)).toContain("Login journey");
  });

  it("rejects semantic output that invents candidate ids, handoff keys, or references", async () => {
    const invented = fence({
      pages: [
        {
          title: "Login handling",
          type: "flow",
          purpose: "p",
          topic: "t",
          candidate_references: [{ kind: "file", path: "src/not-supplied.ts" }],
          source_candidate_ids: ["candidate:made-up"],
          source_handoff_keys: ["GET /api/never-reported"],
        },
      ],
    });
    const agent = createFakeAgent({ respond: () => invented });
    const r = await mergeScoutProposals({
      cwd: process.cwd(),
      scouts: aliasScouts(),
      existingTitles: [],
      agent,
      maxAttempts: 2,
    });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error).toMatch(/unknown candidate "candidate:made-up"/);
    expect(r.error).toMatch(/unknown handoff/);
    expect(r.error).toMatch(/was not supplied by any component candidate/);
    expect(agent.calls).toHaveLength(2); // retried with the errors, then failed
  });

  it("rejects a semantic page that combines evidence from independent components", async () => {
    const scouts = [
      ...aliasScouts(),
      scout({
        sliceId: "area:c",
        candidates: [cand("Billing path", ["src/billing.ts"], "candidate:c1")],
      }),
      scout({
        sliceId: "area:d",
        candidates: [cand("Billing handling", ["src/billing.ts"], "candidate:d1")],
      }),
    ];
    const agent = createFakeAgent({
      respond: fence({
        pages: [
          {
            component_index: 1,
            title: "Combined architecture",
            type: "flow",
            purpose: "incorrect cross-component merge",
            topic: "t",
            candidate_references: [],
            source_candidate_ids: ["candidate:a1", "candidate:c1"],
            source_handoff_keys: [],
          },
        ],
      }),
    });

    const result = await mergeScoutProposals({
      cwd: process.cwd(),
      scouts,
      existingTitles: [],
      agent,
      maxAttempts: 1,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toMatch(/component 1/);
  });

  it("bounds semantic components and conservatively retains deferred aliases", async () => {
    const scouts = Array.from({ length: MAX_SEMANTIC_COMPONENTS + 2 }, (_, index) => [
      scout({
        sliceId: `area:${index}:a`,
        evidenceHash: `evidence-${index}-a`,
        candidates: [
          cand(`Concept ${index} alpha`, [`src/${index}.ts`], `candidate:${index}:a`),
        ],
      }),
      scout({
        sliceId: `area:${index}:b`,
        evidenceHash: `evidence-${index}-b`,
        candidates: [
          cand(`Concept ${index} beta`, [`src/${index}.ts`], `candidate:${index}:b`),
        ],
      }),
    ]).flat();
    const agent = createFakeAgent({ respond: fence({ pages: [] }) });

    const result = await mergeScoutProposals({
      cwd: process.cwd(),
      scouts,
      existingTitles: [],
      agent,
      pageBudget: 50,
    });

    expect(result.ok).toBe(true);
    expect(agent.calls).toHaveLength(1);
    expect(agent.calls[0].prompt.match(/^### Component /gm)).toHaveLength(
      MAX_SEMANTIC_COMPONENTS,
    );
    if (!result.ok) return;
    expect(result.pages.map((page) => page.title)).toEqual([
      "Concept 8 alpha",
      "Concept 8 beta",
      "Concept 9 alpha",
      "Concept 9 beta",
    ]);
    expect(agent.calls[0].prompt).not.toContain("candidate:8:a");
    expect(agent.calls[0].prompt).not.toContain("candidate:9:a");
  });

  it("returns Cancelled before doing any work when the signal is aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const agent = createFakeAgent({ respond: [] });
    const r = await mergeScoutProposals({
      cwd: process.cwd(),
      scouts: aliasScouts(),
      existingTitles: [],
      agent,
      signal: controller.signal,
    });
    expect(r).toEqual({ ok: false, error: "Cancelled" });
    expect(agent.calls).toHaveLength(0);
  });

  it("cannot call repository tools through a real API adapter (integration)", async () => {
    // An ambiguous merge over the DeepSeek adapter must produce requests with
    // no tools and no repository system instruction (COD-105/COD-108).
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
            source_candidate_ids: ["candidate:a1", "candidate:b1"],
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
    const agent = createDeepSeekAgent({ ...DEEPSEEK, apiKey: "key", fetchImpl, createTools });

    const r = await mergeScoutProposals({
      scouts: aliasScouts(),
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
    const r = await mergeScoutProposals({ cwd: process.cwd(), scouts: [scout()], existingTitles: [], agent });
    expect(r).toEqual({ ok: true, pages: [], hiddenByDecisions: 0 });
    expect(agent.calls).toHaveLength(0);
  });

  it("caps mechanical output to the page budget with deterministic ranking", async () => {
    // 13 distinct candidates — all exact — ranked by gaps addressed, then
    // title, and capped in code with no Agent involved.
    const many = Array.from({ length: DEFAULT_PAGE_BUDGET + 5 }, (_, i) =>
      cand(
        `Topic ${String.fromCharCode(65 + i)}`,
        Array.from({ length: (i % 3) + 1 }, (_, g) => `src/f${i}-${g}.ts`),
        `candidate:${i}`,
      ),
    );
    const agent = createFakeAgent({ respond: [] });
    const r = await mergeScoutProposals({
      cwd: process.cwd(),
      scouts: [scout({ candidates: many })],
      existingTitles: [],
      agent,
      pageBudget: DEFAULT_PAGE_BUDGET,
    });
    expect(agent.calls).toHaveLength(0);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.pages).toHaveLength(DEFAULT_PAGE_BUDGET);
    // Most gaps addressed first (3, then 2), ties alphabetical — the exact
    // deterministic ranking, observable through the title order.
    expect(r.pages.map((p) => p.title)).toEqual([
      "Topic C",
      "Topic F",
      "Topic I",
      "Topic L",
      "Topic B",
      "Topic E",
      "Topic H",
      "Topic K",
    ]);
  });
});
