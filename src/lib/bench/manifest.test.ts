import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  ManifestError,
  caseAnchor,
  casesByAnchor,
  describeGoldGaps,
  goldPageIds,
  loadManifest,
  parseManifest,
  precheckGold,
  readPageIds,
  selectCases,
} from "./manifest";
import type { BenchManifest } from "./types";
import { scratchDir } from "@/test/scratch-dir";

const VALID = `
version: 1
anchor: 0d5ad65
scorerVersion: 1
cases:
  - id: qa-agent-capacity
    workflow: qa
    sets: [smoke, blessed]
    question: "How does the capacity pool throttle?"
    gold:
      pages:
        required: [PAGE_A]
        acceptable: [PAGE_B]
  - id: flow-agent-capacity-pool
    workflow: flow
    sets: [blessed]
    topic: Agent capacity pool
    gold:
      references:
        required:
          - { path: src/lib/agents/capacity.ts, symbol: poolFor }
  - id: diff-run-ownership
    workflow: diff
    sets: [blessed]
    shaBefore: 6eb72ca
    shaAfter: c9fe37e
    gold:
      affectedPages: [PAGE_C]
      referencesAfter:
        mustContain:
          - { path: src/lib/wiki/run.ts, symbol: claimRun }
        mustNotContain: []
`;

describe("parseManifest", () => {
  it("parses all three workflow shapes", () => {
    const m = parseManifest(VALID);

    expect(m.cases).toHaveLength(3);
    expect(m.cases.map((c) => c.workflow)).toEqual(["qa", "flow", "diff"]);
  });

  it("defaults omitted gold buckets to empty rather than undefined", () => {
    const m = parseManifest(VALID);
    const flow = m.cases[1];

    if (flow.workflow !== "flow") throw new Error("expected the flow case");
    expect(flow.gold.references.acceptable).toEqual([]);
  });

  it("rejects a non-hex anchor before it can reach a git argv", () => {
    expect(() => parseManifest(VALID.replace("0d5ad65", "--output=/tmp/x"))).toThrow(
      ManifestError,
    );
  });

  it("rejects duplicate case ids, which would silently merge in aggregation", () => {
    const dup = VALID.replace("flow-agent-capacity-pool", "qa-agent-capacity");

    expect(() => parseManifest(dup)).toThrow(/duplicate case id/);
  });

  it("rejects an unknown workflow", () => {
    expect(() => parseManifest(VALID.replace("workflow: qa", "workflow: chat"))).toThrow(
      ManifestError,
    );
  });

  it("rejects a case belonging to no set", () => {
    expect(() => parseManifest(VALID.replace("sets: [smoke, blessed]", "sets: []"))).toThrow(
      ManifestError,
    );
  });

  it("names the offending field in the error", () => {
    let message = "";
    try {
      parseManifest(VALID.replace("version: 1", "version: 2"));
    } catch (err) {
      message = (err as Error).message;
    }

    expect(message).toContain("version");
  });

  it("reports malformed YAML as a manifest error, not a raw parser crash", () => {
    expect(() => parseManifest("version: 1\n  bad: [unclosed")).toThrow(ManifestError);
  });

  it("keeps a qa case's annotation", () => {
    const manifest = parseManifest(
      VALID.replace('    question: "How does', '    kind: behavior\n    difficulty: single-page\n    reason: Only Page.\n    question: "How does'),
    );
    expect(manifest.cases[0]).toMatchObject({ kind: "behavior", difficulty: "single-page", reason: "Only Page." });
  });
});

describe("loadManifest include", () => {
  const STUDY = (include: string, anchor = "0d5ad65") => `
version: 1
anchor: ${anchor}
scorerVersion: 1
include: [${include}]
cases:
  - id: qa-held-out
    workflow: qa
    sets: [blessed]
    question: "Where is it?"
    gold:
      pages:
        required: [PAGE_D]
`;

  async function study(files: Record<string, string>): Promise<string> {
    const dir = await scratchDir("codewiki-manifest-");
    await mkdir(join(dir, "study"), { recursive: true });
    for (const [name, text] of Object.entries(files)) await writeFile(join(dir, name), text, "utf8");
    return dir;
  }

  it("puts the included manifest's cases first, resolving the path against the includer", async () => {
    const dir = await study({ "base.yaml": VALID, "study/manifest.yaml": STUDY("../base.yaml") });
    const manifest = await loadManifest(join(dir, "study", "manifest.yaml"));
    expect(manifest.cases.map((c) => c.id)).toEqual([
      "qa-agent-capacity",
      "flow-agent-capacity-pool",
      "diff-run-ownership",
      "qa-held-out",
    ]);
    expect(manifest).not.toHaveProperty("include");
  });

  it("refuses an included manifest at another anchor, whose gold names other Pages", async () => {
    const dir = await study({ "base.yaml": VALID, "study/manifest.yaml": STUDY("../base.yaml", "c9fe37e") });
    await expect(loadManifest(join(dir, "study", "manifest.yaml"))).rejects.toThrow(/anchor 0d5ad65/);
  });

  it("refuses a case id the included manifest already has", async () => {
    const dir = await study({
      "base.yaml": VALID,
      "study/manifest.yaml": STUDY("../base.yaml").replace("qa-held-out", "qa-agent-capacity"),
    });
    await expect(loadManifest(join(dir, "study", "manifest.yaml"))).rejects.toThrow(/duplicate case id/);
  });

  it("refuses an include from parseManifest, which has no file to resolve it against", () => {
    expect(() => parseManifest(STUDY("../base.yaml"))).toThrow(ManifestError);
  });
});

describe("caseAnchor", () => {
  const manifest = parseManifest(VALID);

  it("uses the manifest anchor for qa and flow", () => {
    expect(caseAnchor(manifest, manifest.cases[0])).toBe("0d5ad65");
    expect(caseAnchor(manifest, manifest.cases[1])).toBe("0d5ad65");
  });

  it("uses a diff case's own shaBefore — its gold describes the wiki back then", () => {
    // Checking it against the manifest anchor would report a Page consolidated
    // away since as a missing gold reference.
    expect(caseAnchor(manifest, manifest.cases[2])).toBe("6eb72ca");
  });
});

describe("casesByAnchor", () => {
  const manifest = parseManifest(VALID);

  it("groups qa and flow together, and each diff case at its own sha", () => {
    const groups = casesByAnchor(manifest, manifest.cases);

    expect([...groups.keys()].sort()).toEqual(["0d5ad65", "6eb72ca"]);
    expect(groups.get("0d5ad65")?.map((c) => c.id)).toEqual([
      "qa-agent-capacity",
      "flow-agent-capacity-pool",
    ]);
    expect(groups.get("6eb72ca")?.map((c) => c.id)).toEqual(["diff-run-ownership"]);
  });

  it("is empty for no cases", () => {
    expect(casesByAnchor(manifest, []).size).toBe(0);
  });
});

describe("selectCases", () => {
  it("returns only the requested set, in manifest order", () => {
    const m = parseManifest(VALID);

    expect(selectCases(m, "smoke").map((c) => c.id)).toEqual(["qa-agent-capacity"]);
    expect(selectCases(m, "blessed")).toHaveLength(3);
  });
});

describe("goldPageIds", () => {
  it("collects both gold tiers for a qa case", () => {
    const m = parseManifest(VALID);

    expect(goldPageIds(m.cases[0]).sort()).toEqual(["PAGE_A", "PAGE_B"]);
  });

  it("collects affected pages for a diff case", () => {
    const m = parseManifest(VALID);

    expect(goldPageIds(m.cases[2])).toEqual(["PAGE_C"]);
  });

  it("is empty for a flow case, whose gold is symbols", () => {
    const m = parseManifest(VALID);

    expect(goldPageIds(m.cases[1])).toEqual([]);
  });
});

/* ------------------------------------------------------------------ */

async function wikiFixture(pages: { slug: string; id?: string }[]): Promise<string> {
  const dir = await scratchDir("codewiki-bench-");
  const wiki = join(dir, ".codewiki");
  await mkdir(wiki);
  for (const p of pages) {
    const front = ["---", "title: T", "type: module", ...(p.id ? [`id: ${p.id}`] : []), "---", "", "body"];
    await writeFile(join(wiki, `${p.slug}.mdx`), front.join("\n"), "utf8");
  }
  return wiki;
}

describe("readPageIds", () => {
  it("maps every page id to its slug", async () => {
    const wiki = await wikiFixture([
      { slug: "alpha", id: "PAGE_A" },
      { slug: "beta", id: "PAGE_B" },
    ]);

    const ids = await readPageIds(wiki);

    expect(ids.get("PAGE_A")).toBe("alpha");
    expect(ids.size).toBe(2);
  });

  it("skips pre-migration pages that carry no id", async () => {
    const wiki = await wikiFixture([{ slug: "alpha" }, { slug: "beta", id: "PAGE_B" }]);

    expect((await readPageIds(wiki)).size).toBe(1);
  });

  it("returns empty for a wiki directory that does not exist", async () => {
    expect((await readPageIds(join(tmpdir(), "codewiki-bench-missing"))).size).toBe(0);
  });
});

describe("precheckGold", () => {
  const manifest: BenchManifest = parseManifest(VALID);

  it("passes when every gold page resolves", async () => {
    const wiki = await wikiFixture([
      { slug: "alpha", id: "PAGE_A" },
      { slug: "beta", id: "PAGE_B" },
      { slug: "gamma", id: "PAGE_C" },
    ]);

    expect(await precheckGold(manifest.cases, wiki)).toEqual([]);
  });

  it("reports every gap at once rather than failing on the first", async () => {
    const wiki = await wikiFixture([{ slug: "alpha", id: "PAGE_A" }]);

    const gaps = await precheckGold(manifest.cases, wiki);

    expect(gaps).toHaveLength(2);
    expect(gaps.map((g) => g.pageId).sort()).toEqual(["PAGE_B", "PAGE_C"]);
  });

  it("attributes each gap to the case that would silently score zero", async () => {
    const wiki = await wikiFixture([{ slug: "gamma", id: "PAGE_C" }]);

    const gaps = await precheckGold(manifest.cases, wiki);

    expect(gaps.every((g) => g.caseId === "qa-agent-capacity")).toBe(true);
  });
});

describe("describeGoldGaps", () => {
  it("names the case, the page, and the anchor", () => {
    const msg = describeGoldGaps([{ caseId: "qa-x", pageId: "PAGE_Z" }], "0d5ad65");

    expect(msg).toContain("qa-x");
    expect(msg).toContain("PAGE_Z");
    expect(msg).toContain("0d5ad65");
  });
});
