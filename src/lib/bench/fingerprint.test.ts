import { describe, expect, it } from "vitest";

import { resolveEvidenceConfig } from "@/lib/evidence/pack";
import { STRATEGY_IDENTITY } from "@/lib/evidence/retrieval";

import {
  compareFingerprints,
  digestManifest,
  digestPromptTemplates,
  digestValue,
  evidenceTreatment,
  repositoryToolsTreatment,
} from "./fingerprint";
import type { BenchFingerprint, BenchManifest } from "./types";

const manifest: BenchManifest = {
  version: 1,
  anchor: "0d5ad65",
  scorerVersion: 1,
  cases: [
    {
      id: "flow-agent-capacity-pool",
      workflow: "flow",
      sets: ["smoke"],
      topic: "Agent capacity pool",
      gold: {
        references: {
          required: [{ path: "src/lib/agents/capacity.ts", symbol: "poolFor" }],
          acceptable: [],
        },
      },
    },
  ],
};

function fingerprint(over: {
  env?: Partial<BenchFingerprint["environment"]>;
  treat?: Partial<BenchFingerprint["treatment"]>;
} = {}): BenchFingerprint {
  return {
    environment: {
      manifestDigest: "abc123",
      caseSet: "smoke",
      scorerVersion: 1,
      trials: 5,
      ...over.env,
    },
    treatment: {
      agent: {
        id: "deepseek",
        model: "deepseek-v4-flash",
        effort: "high",
        transport: "api",
        version: null,
      },
      repositoryAccess: { qa: "full", flow: "full", diff: "full" },
      budgets: {
        maxToolRounds: 24,
        maxToolResultChars: 80_000,
        maxInvocationToolChars: 1_000_000,
        maxOutputTokens: 64_000,
      },
      promptTemplateDigest: "tpl-1",
      codewikiSha: "0d5ad65",
      ...over.treat,
    },
  };
}

describe("digestValue", () => {
  it("is stable across object key order", () => {
    expect(digestValue({ a: 1, b: 2 })).toBe(digestValue({ b: 2, a: 1 }));
  });

  it("is stable across nested key order", () => {
    expect(digestValue({ outer: { a: 1, b: [{ x: 1, y: 2 }] } })).toBe(
      digestValue({ outer: { b: [{ y: 2, x: 1 }], a: 1 } }),
    );
  });

  it("distinguishes different values", () => {
    expect(digestValue({ a: 1 })).not.toBe(digestValue({ a: 2 }));
  });

  it("respects array order, which carries meaning", () => {
    expect(digestValue([1, 2])).not.toBe(digestValue([2, 1]));
  });

  it("distinguishes a missing key from an explicit null", () => {
    expect(digestValue({ a: 1 })).not.toBe(digestValue({ a: 1, b: null }));
  });
});

describe("digestManifest", () => {
  it("changes when the anchor moves — a re-anchor severs the result history", () => {
    expect(digestManifest(manifest)).not.toBe(
      digestManifest({ ...manifest, anchor: "c9fe37e" }),
    );
  });

  it("changes when any gold item changes", () => {
    const edited: BenchManifest = {
      ...manifest,
      cases: [
        {
          ...manifest.cases[0],
          gold: {
            references: {
              required: [{ path: "src/lib/agents/capacity.ts", symbol: "dispatch" }],
              acceptable: [],
            },
          },
        } as BenchManifest["cases"][number],
      ],
    };

    expect(digestManifest(manifest)).not.toBe(digestManifest(edited));
  });

  it("leaves out a qa case's annotation, which describes the question without changing it", () => {
    const qa: BenchManifest = {
      ...manifest,
      cases: [
        {
          id: "qa-example",
          workflow: "qa",
          sets: ["blessed"],
          question: "Where?",
          gold: { pages: { required: ["PAGE_A"], acceptable: [] } },
        },
      ],
    };
    const annotated: BenchManifest = {
      ...qa,
      cases: [{ ...qa.cases[0], kind: "locate", difficulty: "single-page", reason: "Only Page." } as BenchManifest["cases"][number]],
    };
    expect(digestManifest(annotated)).toBe(digestManifest(qa));
  });

  it("is stable for the same manifest", () => {
    expect(digestManifest(manifest)).toBe(digestManifest({ ...manifest }));
  });
});

describe("digestPromptTemplates", () => {
  const sources = [
    { path: "src/lib/wiki/prompts.ts", contents: "A" },
    { path: "src/lib/wiki/authoring-guide.ts", contents: "B" },
  ];

  it("changes when any template's contents change", () => {
    const reworded = [sources[0], { ...sources[1], contents: "B!" }];

    expect(digestPromptTemplates(sources)).not.toBe(digestPromptTemplates(reworded));
  });

  it("is stable across the order the sources were read in", () => {
    expect(digestPromptTemplates(sources)).toBe(
      digestPromptTemplates([sources[1], sources[0]]),
    );
  });

  it("changes when a template is added or removed", () => {
    expect(digestPromptTemplates(sources)).not.toBe(
      digestPromptTemplates([sources[0]]),
    );
  });
});

describe("compareFingerprints", () => {
  it("calls two identical runs comparable with nothing differing", () => {
    const v = compareFingerprints(fingerprint(), fingerprint());

    expect(v.comparable).toBe(true);
    if (!v.comparable) throw new Error("expected comparable");
    expect(v.differingTreatment).toEqual([]);
  });

  it("refuses comparison when the environment differs, and names the fields", () => {
    const v = compareFingerprints(
      fingerprint(),
      fingerprint({ env: { manifestDigest: "def456" } }),
    );

    expect(v.comparable).toBe(false);
    if (v.comparable) throw new Error("expected incomparable");
    expect(v.differingEnvironment).toContain("manifestDigest");
  });

  it("refuses comparison across case sets — smoke is not a baseline", () => {
    const v = compareFingerprints(
      fingerprint(),
      fingerprint({ env: { caseSet: "blessed" } }),
    );

    expect(v.comparable).toBe(false);
  });

  it("refuses comparison when the scorer changed under the results", () => {
    const v = compareFingerprints(
      fingerprint(),
      fingerprint({ env: { scorerVersion: 2 } }),
    );

    expect(v.comparable).toBe(false);
  });

  it("stays comparable across a treatment difference — that is the experiment", () => {
    const v = compareFingerprints(
      fingerprint(),
      fingerprint({ treat: { promptTemplateDigest: "tpl-2" } }),
    );

    expect(v.comparable).toBe(true);
    if (!v.comparable) throw new Error("expected comparable");
    expect(v.differingTreatment).toContain("promptTemplateDigest");
  });

  it("names a differing agent, which is how a reference config is described", () => {
    const v = compareFingerprints(
      fingerprint(),
      fingerprint({
        treat: {
          agent: {
            id: "claude",
            model: null,
            effort: null,
            transport: "cli",
            version: "claude-cli 2.0.1",
          },
        },
      }),
    );

    expect(v.comparable).toBe(true);
    if (!v.comparable) throw new Error("expected comparable");
    expect(v.differingTreatment).toContain("agent");
  });

  it("names a budget change — COD-211 moves codewikiSha, not the anchor", () => {
    const v = compareFingerprints(
      fingerprint(),
      fingerprint({ treat: { codewikiSha: "abcdef0" } }),
    );

    expect(v.comparable).toBe(true);
    if (!v.comparable) throw new Error("expected comparable");
    expect(v.differingTreatment).toContain("codewikiSha");
  });
});

describe("repositoryToolsTreatment (COD-211)", () => {
  const deepseek = { id: "deepseek", nativeRuntime: true };
  const claude = { id: "claude", nativeRuntime: false };

  it("records nothing for the baseline set, so a baseline fingerprint is unchanged", () => {
    expect(repositoryToolsTreatment("baseline", deepseek)).toEqual({ ok: true, treatment: {} });
    expect(repositoryToolsTreatment("baseline", claude)).toEqual({ ok: true, treatment: {} });
  });

  it("records the symbol set for an Agent the native runtime drives", () => {
    const tools = repositoryToolsTreatment("symbols", deepseek);
    expect(tools).toEqual({ ok: true, treatment: { repositoryTools: "symbols" } });

    if (!tools.ok) throw new Error("expected ok");
    const v = compareFingerprints(fingerprint(), fingerprint({ treat: tools.treatment }));
    expect(v).toEqual({ comparable: true, differingTreatment: ["repositoryTools"] });
  });

  it("refuses the symbol set for a CLI Agent, which never declares it", () => {
    // Recorded, it would present a run of the baseline configuration as the
    // experiment: the fingerprint would differ in a tool set nothing applied.
    const tools = repositoryToolsTreatment("symbols", claude);
    expect(tools.ok).toBe(false);
    if (tools.ok) throw new Error("expected a refusal");
    expect(tools.message).toContain('"claude"');
    expect(tools.message).toContain("--tools symbols");
  });
});

describe("evidenceTreatment (COD-204)", () => {
  it("records the whole resolved selection config, with the retrieval that feeds it", () => {
    const config = resolveEvidenceConfig({ budgetTokens: 4_000 });
    const treatment = evidenceTreatment({ config: { budgetTokens: 4_000 }, strategy: "lexical" });
    expect(treatment).toMatchObject({ ...config, workflows: ["qa"], retrieval: STRATEGY_IDENTITY.lexical.name });
  });
});
