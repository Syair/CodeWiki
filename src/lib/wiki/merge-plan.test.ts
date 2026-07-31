import { describe, it, expect } from "vitest";
import {
  canonicalReference,
  normalizeTitle,
  planMerge,
  validateScoutEvidence,
} from "./merge-plan";
import type { ScoutResult } from "./scout-run";
import type { PlanningSlice } from "./planning-slices";
import type { RoutingMap } from "./routing-map";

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

const cand = (
  title: string,
  gaps: string[] = [],
  id?: string,
  refs: Parameters<typeof canonicalReference>[0][] = [],
) => ({
  candidateId: id ?? `candidate:${title.toLowerCase().replace(/\s+/g, "-")}`,
  title,
  type: "flow" as const,
  purpose: "p",
  topic: "t",
  candidate_references: refs,
  seed_gaps_addressed: gaps,
});

/** Minimal routing map with one page holding the given title. */
const mapWith = (title: string): RoutingMap =>
  ({
    version: 1,
    pages: [
      {
        id: "existing",
        slug: "existing",
        path: "existing.mdx",
        url: "/existing",
        title,
        type: "module",
        purpose: "p",
        parent: null,
        provenance: null,
        references: [],
        symbols: [],
        files: [],
        lines: [],
        capabilities: [],
      },
    ],
    byFile: {},
    bySymbol: {},
  }) as unknown as RoutingMap;

describe("normalizeTitle / canonicalReference", () => {
  it("normalizes case and whitespace only — never fuzzy", () => {
    expect(normalizeTitle("  Login   Handling ")).toBe("login handling");
    expect(normalizeTitle("Login")).not.toBe(normalizeTitle("Logins"));
  });

  it("canonicalizes references into stable, kind-faithful keys", () => {
    expect(canonicalReference({ kind: "file", path: "a.ts" })).toBe(
      '{"kind":"file","path":"a.ts"}',
    );
    expect(
      canonicalReference({ kind: "symbol", path: "a.ts", symbol: "x" }),
    ).not.toBe(canonicalReference({ kind: "file", path: "a.ts" }));
  });
});

describe("validateScoutEvidence", () => {
  it("accepts clean evidence", () => {
    expect(validateScoutEvidence([scout({ candidates: [cand("One")] })])).toEqual([]);
  });

  it("rejects duplicate candidate ids, duplicate slice ids, and empty handoff keys", () => {
    const errors = validateScoutEvidence([
      scout({ candidates: [cand("One", [], "candidate:dup")] }),
      scout({
        candidates: [cand("Two", [], "candidate:dup")],
        handoffs: [{ direction: "emit", kind: "http", key: "  " }],
      }),
    ]);
    expect(errors.join("\n")).toMatch(/Duplicate scout slice id/);
    expect(errors.join("\n")).toMatch(/Duplicate candidate id "candidate:dup"/);
    expect(errors.join("\n")).toMatch(/empty key/);
  });

  it("rejects unknown slice ids and candidate references outside the slice scope", () => {
    const slices: PlanningSlice[] = [
      {
        id: "area:a",
        kind: "area",
        seedGaps: ["src/a.ts"],
        contextFiles: ["src/context.ts"],
        edges: [],
        areaIds: ["a"],
        areaTitles: ["A"],
        nearbyPages: [],
        priority: { uniqueGaps: 1, degree: 0, areaCount: 1 },
      },
    ];
    const errors = validateScoutEvidence(
      [
        scout({
          sliceId: "area:a",
          candidates: [
            cand("Outside", ["src/a.ts"], "candidate:outside", [
              { kind: "file", path: "does/not/exist.ts" },
            ]),
          ],
        }),
        scout({ sliceId: "area:unknown" }),
      ],
      slices,
    );

    expect(errors.join("\n")).toMatch(/outside its Planning slice/);
    expect(errors.join("\n")).toMatch(/unknown slice id "area:unknown"/);
  });
});

describe("planMerge", () => {
  it("merges exact duplicates: union of gaps and references, sorted source attribution", () => {
    const planned = planMerge({
      scouts: [
        scout({
          sliceId: "area:a",
          candidates: [
            cand("Login handling", ["src/a.ts"], "candidate:a1", [
              { kind: "file", path: "src/a.ts" },
            ]),
          ],
        }),
        scout({
          sliceId: "area:b",
          candidates: [
            cand("LOGIN  handling", ["src/b.ts", "src/a.ts"], "candidate:b1", [
              { kind: "file", path: "src/a.ts" },
              { kind: "symbol", path: "src/b.ts", symbol: "login" },
            ]),
          ],
        }),
      ],
    });
    expect(planned.ok).toBe(true);
    if (!planned.ok) return;
    expect(planned.plan.components).toHaveLength(0);
    expect(planned.plan.resolved).toHaveLength(1);
    const [draft] = planned.plan.resolved;
    // Representative: most gaps addressed → candidate:b1's title casing wins.
    expect(draft.title).toBe("LOGIN  handling");
    expect(draft.source_candidate_ids).toEqual(["candidate:a1", "candidate:b1"]);
    expect(draft.uniqueGaps).toBe(2);
    expect(draft.candidate_references).toHaveLength(2); // shared file ref deduped
  });

  it("isolates independent ambiguity components — one alias pair, one solo", () => {
    const planned = planMerge({
      scouts: [
        scout({
          sliceId: "area:a",
          candidates: [
            cand("Login handling", ["src/login.ts"], "candidate:a1"),
            cand("Session storage", ["src/session.ts"], "candidate:a2"),
          ],
        }),
        scout({
          sliceId: "area:b",
          candidates: [cand("Login processing", ["src/login.ts"], "candidate:b1")],
        }),
      ],
    });
    expect(planned.ok).toBe(true);
    if (!planned.ok) return;
    expect(planned.plan.resolved.map((d) => d.title)).toEqual(["Session storage"]);
    expect(planned.plan.components).toHaveLength(1);
    const [component] = planned.plan.components;
    if (component.kind !== "alias") throw new Error("expected alias component");
    expect(component.entries.map((e) => e.candidate.candidateId)).toEqual([
      "candidate:a1",
      "candidate:b1",
    ]);
    // The semantic step may cite only the ambiguous candidates.
    expect(planned.plan.allowedCandidateIds).toEqual(["candidate:a1", "candidate:b1"]);
  });

  it("treats a normalized-title collision across types as ambiguous, not identical", () => {
    const planned = planMerge({
      scouts: [
        scout({
          candidates: [
            cand("Session lifecycle", [], "candidate:flow1"),
            { ...cand("session lifecycle", [], "candidate:mod1"), type: "module" as const },
          ],
        }),
      ],
    });
    expect(planned.ok).toBe(true);
    if (!planned.ok) return;
    expect(planned.plan.resolved).toHaveLength(0);
    expect(planned.plan.components).toHaveLength(1);
  });

  it("drops exact overlap with existing Pages before any grouping", () => {
    const planned = planMerge({
      scouts: [
        scout({
          candidates: [
            cand("Session model", [], "candidate:dup-of-existing"),
            cand("Token rotation", ["src/t.ts"], "candidate:fresh"),
          ],
        }),
      ],
      existingMap: mapWith("Session model"),
    });
    expect(planned.ok).toBe(true);
    if (!planned.ok) return;
    expect(planned.plan.resolved.map((d) => d.title)).toEqual(["Token rotation"]);
    expect(planned.plan.components).toHaveLength(0);
  });

  it("makes each exact Handoff join its own component with citable related candidates", () => {
    const planned = planMerge({
      scouts: [
        scout({
          sliceId: "area:fe",
          candidates: [cand("Login screen", [], "candidate:fe1")],
          handoffs: [{ direction: "consume", kind: "http", key: "POST /api/login" }],
        }),
        scout({
          sliceId: "area:api",
          candidates: [cand("Login endpoint", [], "candidate:api1")],
          handoffs: [{ direction: "emit", kind: "http", key: "POST /api/login" }],
        }),
      ],
    });
    expect(planned.ok).toBe(true);
    if (!planned.ok) return;
    // Candidates were unambiguous — they resolve mechanically…
    expect(planned.plan.resolved.map((d) => d.title).sort()).toEqual([
      "Login endpoint",
      "Login screen",
    ]);
    // …while the join is a separate semantic question with its own context.
    expect(planned.plan.components).toHaveLength(1);
    const [component] = planned.plan.components;
    if (component.kind !== "handoff") throw new Error("expected handoff component");
    expect(component.join.key).toBe("POST /api/login");
    expect(component.related.map((e) => e.candidate.candidateId)).toEqual([
      "candidate:api1",
      "candidate:fe1",
    ]);
    expect(planned.plan.allowedHandoffKeys).toEqual(["POST /api/login"]);
  });

  it("does not join identical keys across different Handoff kinds", () => {
    const planned = planMerge({
      scouts: [
        scout({
          sliceId: "area:http",
          handoffs: [{ direction: "emit", kind: "http", key: "orders" }],
        }),
        scout({
          sliceId: "area:queue",
          handoffs: [{ direction: "consume", kind: "queue", key: "orders" }],
        }),
      ],
    });
    expect(planned).toMatchObject({ ok: true, plan: { joins: [] } });
  });

  it("is deterministic across repeated runs", () => {
    const scouts = [
      scout({
        sliceId: "area:a",
        candidates: [
          cand("Alpha", ["src/1.ts"], "candidate:1"),
          cand("Beta", ["src/1.ts"], "candidate:2"),
          cand("Gamma", ["src/2.ts"], "candidate:3"),
        ],
        handoffs: [{ direction: "emit", kind: "event", key: "user.created" }],
      }),
      scout({
        sliceId: "area:b",
        candidates: [cand("Delta", ["src/3.ts"], "candidate:4")],
        handoffs: [{ direction: "consume", kind: "event", key: "user.created" }],
      }),
    ];
    expect(JSON.stringify(planMerge({ scouts }))).toBe(
      JSON.stringify(planMerge({ scouts })),
    );
  });
});
