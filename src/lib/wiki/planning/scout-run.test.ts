import { describe, it, expect } from "vitest";
import {
  proposeSliceScout,
  runScouts,
  buildScoutPrompt,
  boundScoutFileScope,
  SCOUT_CONCURRENCY,
  type ScoutOneResult,
} from "./scout-run";
import { type PlanningSlice } from "./planning-slices";
import {
  MAX_NEARBY_PAGES,
  MAX_SCOUT_PROMPT_CHARS,
  MAX_SCOUT_PAGE_FIELD_CHARS,
  MAX_SLICE_CONTEXT_FILES,
  MAX_SLICE_TARGETS,
  MAX_CANDIDATE_REFERENCES,
  MAX_SCOUT_CANDIDATES,
  MAX_SCOUT_FILES,
  MAX_SCOUT_HANDOFFS,
} from "./planning-contract";
import { createFakeAgent } from "@/test/agents";

const fence = (o: unknown) => "```json\n" + JSON.stringify(o) + "\n```";

const slice = (over: Partial<PlanningSlice> = {}): PlanningSlice => ({
  id: "area:auth",
  kind: "area",
  seedGaps: ["src/auth/login.ts"],
  contextFiles: ["src/shared/session.ts"],
  edges: [],
  areaIds: ["auth"],
  areaTitles: ["Auth"],
  nearbyPages: [],
  priority: { uniqueGaps: 1, degree: 5, areaCount: 1 },
  ...over,
});

const goodOutput = {
  candidates: [
    {
      title: "Login handling",
      type: "flow",
      purpose: "How login works.",
      topic: "Document login.",
      candidate_references: [{ kind: "file", path: "src/auth/login.ts" }],
      seed_gaps_addressed: ["src/auth/login.ts"],
    },
  ],
  handoffs: [{ direction: "emit", kind: "http", key: "POST /api/login" }],
};

describe("buildScoutPrompt", () => {
  it("lists target gaps and marks context as non-target; flags a boundary crossing", () => {
    const p = buildScoutPrompt({
      slice: slice({
        kind: "boundary",
        areaTitles: ["Frontend", "API"],
        contextFiles: ["src/shared/session.ts"],
      }),
    });
    expect(p).toContain("src/auth/login.ts");
    expect(p).toContain("Frontend ↔ API");
    expect(p).toContain("do NOT treat as targets");
  });

  it("bounds prompt serialization for a hot file with thousands of nearby Pages", () => {
    const nearbyPages = [
      {
        id: "local",
        title: `Local page ${"title ".repeat(500)}`,
        type: "module" as const,
        role: "content" as const,
        parent: "auth",
        purpose: `The highest-ranked local page. ${"purpose ".repeat(500)}`,
      },
      ...Array.from({ length: 1_999 }, (_, index) => ({
        id: `hot-${index}`,
        title: `Hot page ${index} ${"title ".repeat(500)}`,
        type: "module" as const,
        role: "content" as const,
        parent: "auth",
        purpose: "A page citing the hot file.",
      })),
    ];
    const prompt = buildScoutPrompt({
      slice: slice({
        nearbyPages,
        areaContext: [
          {
            id: "auth",
            title: "Auth",
            type: "overview",
            role: "area",
            parent: null,
            purpose: "Authentication area",
          },
        ],
        planningBrief: "x".repeat(MAX_SCOUT_PROMPT_CHARS * 2),
      }),
    });

    expect(nearbyPages.length).toBeGreaterThan(MAX_NEARBY_PAGES);
    expect(prompt.length).toBeLessThanOrEqual(MAX_SCOUT_PROMPT_CHARS);
    expect(prompt).toContain("## Your task");
    expect(prompt).toContain("Output discipline (strict)");
    expect(prompt).toContain("Hot page 0");
    expect(prompt).toContain("Local page");
    expect(prompt).toContain("Auth");
    expect(nearbyPages[0].title.length).toBeGreaterThan(MAX_SCOUT_PAGE_FIELD_CHARS);
  });

  it("keeps the slice evidence inside the budget when a retry feeds back many errors", async () => {
    // A batch-sized answer can fail on every field of every candidate; the
    // retry must still show the scout which files it is scouting.
    const validationErrors = Array.from(
      { length: 400 },
      (_, index) => `candidates.${index}.candidate_references: ${"too long ".repeat(10)}`,
    );
    const prompt = buildScoutPrompt({ slice: slice(), validationErrors });

    expect(prompt.length).toBeLessThanOrEqual(MAX_SCOUT_PROMPT_CHARS);
    expect(prompt).toContain("## Target gaps");
    expect(prompt).toContain("- src/auth/login.ts");
    expect(prompt).toContain(validationErrors[0]);
  });
});

describe("proposeSliceScout", () => {
  it("returns validated candidates and handoffs", async () => {
    const agent = createFakeAgent({ respond: fence(goodOutput) });
    const r = await proposeSliceScout({ cwd: process.cwd(), slice: slice(), agent });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.result.sliceId).toBe("area:auth");
    expect(r.result.candidates).toHaveLength(1);
    expect(r.result.candidates[0].candidateId).toMatch(/^candidate:/);
    expect(r.result.handoffs[0].key).toBe("POST /api/login");
  });

  it("restricts repository access to the slice's seed and context paths", async () => {
    const agent = createFakeAgent({ respond: fence(goodOutput) });
    const r = await proposeSliceScout({ cwd: process.cwd(), slice: slice(), agent });
    expect(r.ok).toBe(true);
    expect(agent.calls[0].opts.repositoryAccess).toEqual({
      mode: "scoped",
      paths: ["src/auth/login.ts", "src/shared/session.ts"],
    });
    // Cost attribution labels the invocation with its slice (COD-106).
    expect(agent.calls[0].opts.attribution).toEqual({
      stage: "scout",
      unit: "area:auth",
    });
  });

  it("bounds and deduplicates repository access for a directly constructed slice", async () => {
    const seedGaps = [
      "src/auth/login.ts",
      ...Array.from({ length: MAX_SLICE_TARGETS + 8 }, (_, i) => `src/auth/seed-${i}.ts`),
      "src/auth/login.ts",
    ];
    const contextFiles = [
      "src/auth/login.ts",
      ...Array.from({ length: MAX_SLICE_CONTEXT_FILES + 8 }, (_, i) => `src/shared/context-${i}.ts`),
      "src/shared/context-0.ts",
    ];
    const directSlice = slice({ seedGaps, contextFiles });
    const bounded = boundScoutFileScope(directSlice);
    const agent = createFakeAgent({
      respond: fence({
        candidates: [
          {
            ...goodOutput.candidates[0],
            candidate_references: [{ kind: "file", path: "src/auth/login.ts" }],
          },
        ],
        handoffs: [],
      }),
    });

    const result = await proposeSliceScout({ cwd: process.cwd(), slice: directSlice, agent });

    expect(result.ok).toBe(true);
    expect(bounded.seedGaps).toHaveLength(MAX_SLICE_TARGETS);
    expect(bounded.contextFiles).toHaveLength(MAX_SLICE_CONTEXT_FILES);
    expect(new Set(bounded.seedGaps).size).toBe(bounded.seedGaps.length);
    expect(new Set(bounded.contextFiles).size).toBe(bounded.contextFiles.length);
    expect(bounded.seedGaps.every((path) => !bounded.contextFiles.includes(path))).toBe(true);
    expect(agent.calls[0].opts.repositoryAccess).toEqual({
      mode: "scoped",
      paths: [...bounded.seedGaps, ...bounded.contextFiles],
    });
    // The target and context sections use the same bounded scope as access.
    expect(agent.calls[0].prompt).toContain("src/auth/login.ts");
    expect(agent.calls[0].prompt).not.toContain("src/auth/seed-20.ts");
  });

  it("clamps claimed seed gaps to the slice's real seeds — a scout can't invent targets", async () => {
    const agent = createFakeAgent({
      respond: fence({
        candidates: [
          {
            title: "Login handling",
            type: "flow",
            purpose: "x",
            topic: "y",
            candidate_references: [],
            // claims a real seed AND a made-up gap outside the slice.
            seed_gaps_addressed: ["src/auth/login.ts", "src/made/up.ts"],
          },
        ],
        handoffs: [],
      }),
    });
    const r = await proposeSliceScout({ cwd: process.cwd(), slice: slice(), agent });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.result.candidates[0].seed_gaps_addressed).toEqual(["src/auth/login.ts"]);
  });

  it("rejects candidate references outside the scout's seed and context scope", async () => {
    const agent = createFakeAgent({
      respond: fence({
        candidates: [
          {
            ...goodOutput.candidates[0],
            candidate_references: [{ kind: "file", path: "does/not/exist.ts" }],
          },
        ],
        handoffs: [],
      }),
    });

    const result = await proposeSliceScout({ cwd: process.cwd(), slice: slice(), agent, maxAttempts: 1 });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toMatch(/outside this Planning slice/);
  });

  it("retries a runbook title then fails cleanly after maxAttempts", async () => {
    const agent = createFakeAgent({
      respond: fence({
        candidates: [
          { title: "How login works", type: "flow", purpose: "x", topic: "y", candidate_references: [] },
        ],
        handoffs: [],
      }),
    });
    const r = await proposeSliceScout({ cwd: process.cwd(), slice: slice(), agent, maxAttempts: 1 });
    expect(r.ok).toBe(false);
  });

  it.each([
    {
      label: "candidates",
      output: () => ({
        candidates: Array.from({ length: MAX_SCOUT_CANDIDATES + 1 }, (_, i) => ({
          ...goodOutput.candidates[0],
          title: `Login handling ${i}`,
        })),
        handoffs: [],
      }),
    },
    {
      label: "handoffs",
      output: () => ({
        candidates: [],
        handoffs: Array.from({ length: MAX_SCOUT_HANDOFFS + 1 }, (_, i) => ({
          direction: "emit" as const,
          kind: "http" as const,
          key: `POST /api/login/${i}`,
        })),
      }),
    },
    {
      label: "candidate_references",
      output: () => ({
        candidates: [
          {
            ...goodOutput.candidates[0],
            candidate_references: Array.from(
              { length: MAX_CANDIDATE_REFERENCES + 1 },
              () => ({ kind: "file" as const, path: "src/auth/login.ts" }),
            ),
          },
        ],
        handoffs: [],
      }),
    },
    {
      label: "seed_gaps_addressed",
      output: () => ({
        candidates: [
          {
            ...goodOutput.candidates[0],
            seed_gaps_addressed: Array.from(
              { length: MAX_SCOUT_FILES + 1 },
              (_, i) => `src/auth/seed-${i}.ts`,
            ),
          },
        ],
        handoffs: [],
      }),
    },
  ])("rejects oversized $label output without a second paid attempt", async ({ output, label }) => {
    const agent = createFakeAgent({ respond: fence(output()) });
    const result = await proposeSliceScout({ cwd: process.cwd(), slice: slice(), agent, maxAttempts: 1 });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toMatch(new RegExp(`Scout failed after 1 attempts.*${label}`));
    expect(agent.calls).toHaveLength(1);
  });
});

describe("runScouts", () => {
  it("scouts every slice and collects results", async () => {
    const agent = createFakeAgent({ respond: () => fence(goodOutput) });
    const slices = [slice({ id: "area:a" }), slice({ id: "area:b" }), slice({ id: "area:c" })];
    const { results, failures } = await runScouts({ cwd: process.cwd(), slices, agent });
    expect(results.map((r) => r.sliceId).sort()).toEqual(["area:a", "area:b", "area:c"]);
    expect(failures).toHaveLength(0);
  });

  it("isolates a failed scout without halting the batch", async () => {
    const slices = [slice({ id: "area:ok1" }), slice({ id: "area:bad" }), slice({ id: "area:ok2" })];
    const propose = async ({ slice: s }: { slice: PlanningSlice }): Promise<ScoutOneResult> =>
      s.id === "area:bad"
        ? { ok: false, error: "boom" }
        : { ok: true, result: { sliceId: s.id, kind: "area", areaIds: [], areaTitles: [], nearbyPages: [], evidenceHash: "", candidates: [], handoffs: [] } };
    const { results, failures } = await runScouts({
      cwd: process.cwd(),
      slices,
      agent: createFakeAgent({ respond: "" }),
      propose,
    });
    expect(results.map((r) => r.sliceId).sort()).toEqual(["area:ok1", "area:ok2"]);
    expect(failures).toEqual([{ sliceId: "area:bad", error: "boom" }]);
  });

  it("never exceeds the concurrency bound", async () => {
    let inFlight = 0;
    let peak = 0;
    const slices = Array.from({ length: 9 }, (_, i) => slice({ id: `area:${i}` }));
    const propose = async ({ slice: s }: { slice: PlanningSlice }): Promise<ScoutOneResult> => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      return { ok: true, result: { sliceId: s.id, kind: "area", areaIds: [], areaTitles: [], nearbyPages: [], evidenceHash: "", candidates: [], handoffs: [] } };
    };
    await runScouts({ cwd: process.cwd(), slices, agent: createFakeAgent({ respond: "" }), propose, concurrency: SCOUT_CONCURRENCY });
    expect(peak).toBeLessThanOrEqual(SCOUT_CONCURRENCY);
    expect(peak).toBeGreaterThan(1); // actually ran in parallel
  });

  it("stops launching when the signal is already aborted", async () => {
    const ctrl = new AbortController();
    ctrl.abort();
    let calls = 0;
    const propose = async (): Promise<ScoutOneResult> => {
      calls++;
      return { ok: true, result: { sliceId: "x", kind: "area", areaIds: [], areaTitles: [], nearbyPages: [], evidenceHash: "", candidates: [], handoffs: [] } };
    };
    const { results } = await runScouts({
      cwd: process.cwd(),
      slices: [slice(), slice({ id: "area:b" })],
      agent: createFakeAgent({ respond: "" }),
      propose,
      signal: ctrl.signal,
    });
    expect(calls).toBe(0);
    expect(results).toHaveLength(0);
  });
});
