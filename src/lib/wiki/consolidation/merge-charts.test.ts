import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { newPageId } from "@/lib/wiki/page/id";
import { featureMapPath } from "@/lib/wiki/store/layout";
import { testFeature, testMap } from "@/test/feature-map";
import { scratchDir } from "@/test/scratch-dir";
import { stateChartBody } from "@/test/state-chart-page";
import type { EnrichedMerge, PageRef } from "./consolidate";
import { withMergeStateCharts } from "./merge-charts";

const page = (id: string, title: string, body: string) =>
  `---\nid: ${id}\ntitle: ${title}\ntype: flow\ngenerated_at_sha: abc1234\nreferences: []\n---\n\n${body}\n`;

const pageRef = (id: string, slug: string): PageRef => ({ id, slug, title: slug, url: `/${slug}`, purpose: "" });

const merge = (keep: PageRef, dissolve: PageRef): EnrichedMerge => ({
  keep,
  dissolve,
  keepCategory: null,
  dissolveCategory: null,
  crossCategory: false,
  score: 0.9,
  sharedRefs: [],
});

describe("the State charts a proposed merge moves", () => {
  const [KEEP, CHARTED, CLASH, PLAIN] = [newPageId(), newPageId(), newPageId(), newPageId()];
  let root: string;
  let wikiDir: string;
  beforeEach(async () => {
    root = await scratchDir("codewiki-merge-charts-");
    wikiDir = join(root, ".codewiki");
    await mkdir(wikiDir, { recursive: true });
    await writeFile(join(wikiDir, "keep.mdx"), page(KEEP, "Keep", "Keep body."), "utf8");
    await writeFile(join(wikiDir, "charted.mdx"), page(CHARTED, "Charted", stateChartBody()), "utf8");
    await writeFile(join(wikiDir, "clash.mdx"), page(CLASH, "Clash", stateChartBody()), "utf8");
    await writeFile(join(wikiDir, "plain.mdx"), page(PLAIN, "Plain", "No chart."), "utf8");
    const map = testMap([testFeature("Sign in", { charts: [{ ownerPageId: CHARTED, chartId: "sign-in" }] })]);
    await writeFile(featureMapPath(wikiDir), JSON.stringify(map, null, 2), "utf8");
  });
  afterEach(async () => rm(root, { recursive: true, force: true }));

  it("lists each chart a merge moves and the Features that link it, and marks a merge that cannot move one", async () => {
    const proposal = await withMergeStateCharts(wikiDir, {
      merges: [
        merge(pageRef(KEEP, "keep"), pageRef(CHARTED, "charted")),
        merge(pageRef(CHARTED, "charted"), pageRef(CLASH, "clash")),
        merge(pageRef(KEEP, "keep"), pageRef(PLAIN, "plain")),
      ],
      reparents: [],
    });

    const [moves, clashes, plain] = proposal.merges;
    expect(moves?.stateCharts).toEqual({
      charts: [{ chartId: "sign-in", task: "Sign in to the app", linkedBy: ["Sign in"] }],
      blocked: null,
    });
    expect(clashes?.stateCharts).toMatchObject({ charts: [], blocked: expect.stringMatching(/both hold a State chart "sign-in".*once.$/) });
    expect(plain?.stateCharts).toBeUndefined();
  });
});
