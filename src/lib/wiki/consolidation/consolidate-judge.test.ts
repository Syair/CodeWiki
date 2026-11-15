import { describe, expect, it } from "vitest";
import {
  buildJudgePrompt,
  judgeCandidates,
  judgeConsolidation,
  validateJudgePlan,
  JudgePlanRawSchema,
} from "./consolidate-judge";
import type { EnrichedProposal, PageRef } from "./consolidate";
import { createFakeAgent } from "@/test/agents";

const ref = (id: string, title: string, purpose: string): PageRef => ({
  id,
  slug: id.toLowerCase(),
  title,
  url: `/wiki/${id.toLowerCase()}--${id}`,
  purpose,
});

const shelfA = ref("ID_SHELF_A", "Agent runtime", "Agent execution pieces.");
const shelfB = ref("ID_SHELF_B", "Planning lifecycle", "Planning pieces.");

/** One merge + one cross-shelf re-parent — enough to exercise every line kind. */
const proposal: EnrichedProposal = {
  merges: [
    {
      keep: ref("ID_KEEP", "Generation controls", "The generate/regenerate modals."),
      dissolve: ref("ID_GONE", "Generation progress", "The shared progress component."),
      keepCategory: shelfB,
      dissolveCategory: shelfB,
      crossCategory: false,
      score: 0.8,
      sharedRefs: ["src/components/wiki/generate-modal.tsx"],
    },
  ],
  reparents: [
    {
      page: ref("ID_PAGE", "Model setup", "Documents the /wiki/models screen."),
      currentParent: ref("ID_OLD", "Agent runtime and model selection", "The agent shelf."),
      newParent: ref("ID_NEW", "Plan and review screens", "The planning UI area."),
      currentCategory: shelfA,
      newCategory: shelfB,
      categoryChanged: true,
      currentScore: 0,
      score: 0.7,
      improvement: 0.7,
      confident: true,
    },
  ],
};

const fence = (json: string) => "```json\n" + json + "\n```";

describe("judgeCandidates", () => {
  it("assigns stable handles, merges first, keyed by dissolve/page id", () => {
    const candidates = judgeCandidates(proposal);
    expect(candidates.map((c) => [c.handle, c.kind, c.id])).toEqual([
      ["C0", "merge", "ID_GONE"],
      ["C1", "reparent", "ID_PAGE"],
    ]);
  });

  it("carries the destination, so a candidate is the move and not just its subject", () => {
    const candidates = judgeCandidates(proposal);
    expect(candidates.map((c) => c.target)).toEqual(["ID_KEEP", "ID_NEW"]);
  });
});

describe("buildJudgePrompt (the meaning-only firewall)", () => {
  const prompt = buildJudgePrompt({ candidates: judgeCandidates(proposal) });

  it("carries titles, purposes, and the shelf transition", () => {
    expect(prompt).toContain('"Model setup" — Documents the /wiki/models screen.');
    expect(prompt).toContain('"Plan and review screens" — The planning UI area.');
    expect(prompt).toContain('MOVES OUT of "Agent runtime" INTO "Planning lifecycle"');
  });

  it("never carries reference paths", () => {
    // sharedRefs exist on the proposal; the prompt must not leak them — the
    // judge reads meaning, not source (the meaning/source firewall).
    expect(prompt).not.toContain("src/");
    expect(prompt).not.toContain(".tsx");
  });

  it("folds validation errors into a retry prompt", () => {
    const retry = buildJudgePrompt({
      candidates: judgeCandidates(proposal),
      validationErrors: ['Candidate "C1" was not judged.'],
    });
    expect(retry).toContain('Candidate "C1" was not judged.');
  });
});

describe("validateJudgePlan (coverage contract)", () => {
  const handles = ["C0", "C1"];
  const parse = (p: unknown) => JudgePlanRawSchema.parse(p);

  it("accepts a complete judgement set", () => {
    const raw = parse({
      judgements: [
        { candidate: "C0", verdict: "endorse" },
        { candidate: "C1", verdict: "flag", reason: "Wrong shelf." },
      ],
    });
    expect(validateJudgePlan(raw, handles)).toEqual([]);
  });

  it("flags an unjudged candidate", () => {
    const raw = parse({ judgements: [{ candidate: "C0", verdict: "endorse" }] });
    expect(validateJudgePlan(raw, handles).some((e) => e.includes("C1"))).toBe(true);
  });

  it("flags an unknown handle and a duplicate", () => {
    const raw = parse({
      judgements: [
        { candidate: "C0", verdict: "endorse" },
        { candidate: "C0", verdict: "endorse" },
        { candidate: "C9", verdict: "endorse" },
      ],
    });
    const errs = validateJudgePlan(raw, handles);
    expect(errs.some((e) => e.includes('"C9"'))).toBe(true);
    expect(errs.some((e) => e.includes("2 times"))).toBe(true);
  });

  it("rejects a flag without a reason", () => {
    const raw = parse({
      judgements: [
        { candidate: "C0", verdict: "flag" },
        { candidate: "C1", verdict: "endorse" },
      ],
    });
    expect(validateJudgePlan(raw, handles).some((e) => e.includes("without a reason"))).toBe(true);
  });
});

describe("judgeConsolidation (full loop)", () => {
  it("maps handles back to kind + id verdicts", async () => {
    const agent = createFakeAgent({
      respond: fence(
        JSON.stringify({
          judgements: [
            { candidate: "C0", verdict: "endorse" },
            { candidate: "C1", verdict: "flag", reason: "Model setup belongs on the agent shelf." },
          ],
        }),
      ),
    });
    const outcome = await judgeConsolidation({ cwd: process.cwd(), proposal, agent });
    expect(outcome).toEqual({
      ok: true,
      verdicts: [
        { kind: "merge", id: "ID_GONE", target: "ID_KEEP", verdict: "endorse" },
        {
          kind: "reparent",
          id: "ID_PAGE",
          target: "ID_NEW",
          verdict: "flag",
          reason: "Model setup belongs on the agent shelf.",
        },
      ],
    });
  });

  it("invokes the agent with repositoryAccess none — the judge never reads source", async () => {
    const agent = createFakeAgent({
      respond: fence(
        JSON.stringify({
          judgements: [
            { candidate: "C0", verdict: "endorse" },
            { candidate: "C1", verdict: "endorse" },
          ],
        }),
      ),
    });
    await judgeConsolidation({ cwd: process.cwd(), proposal, agent });
    expect(agent.calls).toHaveLength(1);
    expect(agent.calls[0].opts.repositoryAccess).toEqual({ mode: "none" });
  });

  it("retries once with the coverage errors folded in", async () => {
    const incomplete = fence(
      JSON.stringify({ judgements: [{ candidate: "C0", verdict: "endorse" }] }),
    );
    const complete = fence(
      JSON.stringify({
        judgements: [
          { candidate: "C0", verdict: "endorse" },
          { candidate: "C1", verdict: "endorse" },
        ],
      }),
    );
    const agent = createFakeAgent({ respond: [incomplete, complete] });
    const outcome = await judgeConsolidation({ cwd: process.cwd(), proposal, agent });
    expect(outcome.ok).toBe(true);
    expect(agent.calls).toHaveLength(2);
    expect(agent.calls[1].prompt).toContain('"C1" was not judged');
  });

  it("short-circuits an empty proposal without invoking the agent", async () => {
    const agent = createFakeAgent({ respond: [] });
    const outcome = await judgeConsolidation({
      cwd: process.cwd(),
      proposal: { merges: [], reparents: [] },
      agent,
    });
    expect(outcome).toEqual({ ok: true, verdicts: [] });
    expect(agent.calls).toHaveLength(0);
  });
});
