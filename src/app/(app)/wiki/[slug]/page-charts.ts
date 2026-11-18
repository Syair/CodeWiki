import { checkPageFormat } from "@/lib/wiki/store/format-health";
import type { ReadPageCharts } from "@/lib/wiki/reader/feature-view";
import { compilePageCached } from "./compile-cache";

/**
 * The State charts a Page holds, read the way the Page route reads the Page:
 * the format check first, then the one compile whose State chart gate and
 * expression gate decide what a chart is. A Page the reader would show as
 * malformed therefore has no chart anywhere else, and a chart shown on the
 * Feature map, on its own URL or in a search result is the model its owner
 * Page renders. Both steps are memoized by the Page source.
 */
export const readPageCharts: ReadPageCharts = async (source) => {
  try {
    const format = await checkPageFormat(source);
    if (!format.ok) return { ok: false, errors: format.errors };
    return { ok: true, charts: (await compilePageCached(source)).stateCharts };
  } catch (err) {
    return { ok: false, errors: [err instanceof Error ? err.message : String(err)] };
  }
};
