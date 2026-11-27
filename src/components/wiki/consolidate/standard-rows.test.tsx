import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import type { EnrichedMerge, PageRef } from "@/lib/wiki/consolidation/consolidate";
import { LoadedView } from "./standard-rows";
import { defaultSelection, mergeKey, type Data } from "./standard-proposal";

const pageRef = (id: string, title: string): PageRef => ({ id, slug: id, title, url: `/${id}`, purpose: "" });

const merge = (dissolve: PageRef, stateCharts?: EnrichedMerge["stateCharts"]): EnrichedMerge => ({
  keep: pageRef("keep", "Kept Page"),
  dissolve,
  keepCategory: null,
  dissolveCategory: null,
  crossCategory: false,
  score: 0.9,
  sharedRefs: [],
  ...(stateCharts ? { stateCharts } : {}),
});

const moves = merge(pageRef("moves", "Planning"), {
  charts: [{ chartId: "planning-run", task: "Plan the wiki", linkedBy: ["Build the initial wiki"] }],
  blocked: null,
});
const blocked = merge(pageRef("blocked", "Clashing"), {
  charts: [],
  blocked: 'both hold a State chart "planning-run".',
});
const plain = merge(pageRef("plain", "Plain"));

const data: Data = {
  status: { due: true, currentCount: 9, baseline: null, sinceCount: 9, threshold: 5 },
  proposal: { merges: [moves, blocked, plain], reparents: [] },
};

afterEach(cleanup);

describe("a merge in the Consolidation review and the State charts it moves", () => {
  it("names each chart a merge moves and the Features that link it, and why a merge cannot move one", () => {
    render(
      <LoadedView
        data={data}
        selected={defaultSelection(data)}
        verdicts={null}
        judgeBar={null}
        onToggle={vi.fn()}
        onApply={vi.fn()}
        onDismiss={vi.fn()}
      />,
    );

    const [moved] = document.querySelectorAll("[data-merge-state-charts='moves']");
    expect(moved?.textContent).toContain("Moves the State chart Plan the wiki into the kept Page · linked by Build the initial wiki");
    expect(screen.getByText(/Applying this merge would be refused: both hold a State chart "planning-run"/)).toBeTruthy();
    expect(document.querySelectorAll("[data-merge-state-charts]")).toHaveLength(2);
  });

  it("leaves a merge that cannot move its charts unchecked", () => {
    const selected = defaultSelection(data);
    expect(selected.has(mergeKey(moves))).toBe(true);
    expect(selected.has(mergeKey(blocked))).toBe(false);
    expect(selected.has(mergeKey(plain))).toBe(true);
  });
});
