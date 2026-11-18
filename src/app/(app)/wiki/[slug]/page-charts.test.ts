import { describe, expect, it } from "vitest";
import {
  FORGED_CHART_BODIES,
  FORGED_TASK,
  stateChartBody,
  stateChartPage,
} from "@/test/state-chart-page";
import { compilePageCached } from "./compile-cache";
import { readPageCharts } from "./page-charts";

describe("readPageCharts", () => {
  it("returns the models the Page's own compile read, and no copy of them", async () => {
    const source = stateChartPage();
    const read = await readPageCharts(source);

    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.charts.map((chart) => chart.id)).toEqual(["sign-in"]);
    // The same objects the owner Page renders: one model, two views.
    expect(read.charts).toBe((await compilePageCached(source)).stateCharts);
  });

  it("returns no chart for a Page that holds none", async () => {
    expect(await readPageCharts(stateChartPage("Prose only.\n"))).toEqual({ ok: true, charts: [] });
  });

  it("reports a Page the reader would show as malformed, and reads no chart out of it", async () => {
    const read = await readPageCharts(stateChartPage(`${stateChartBody()}\n<Rogue />\n`));
    expect(read.ok).toBe(false);
    if (!read.ok) expect(read.errors.join("\n")).toMatch(/Rogue/);
  });

  it("reports a Page whose frontmatter does not parse", async () => {
    expect((await readPageCharts(`---\ntitle: [unclosed\n---\n\n${stateChartBody()}`)).ok).toBe(false);
  });

  it.each(FORGED_CHART_BODIES)(
    "reads no forged model out of %s",
    async (_what, body) => {
      const read = await readPageCharts(stateChartPage(body));
      // The gate refuses the Page, or accepts it without the forged chart:
      // either way nothing the Page computed is returned as a chart.
      const tasks = read.ok ? read.charts.map((chart) => chart.task) : [];
      expect(tasks).not.toContain(FORGED_TASK);
    },
  );
});
