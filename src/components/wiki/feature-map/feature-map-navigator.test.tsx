import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { pageIdKey } from "@/lib/wiki/page/page-url";
import type { StateChartModel } from "@/lib/wiki/page/state-chart";
import { featureMapWikiUrl, featureWikiUrl } from "@/lib/wiki/placement/reader-url";
import type { MapVerdicts } from "@/lib/drift/map-verdict-model";
import { layOutFeatureMapFlows, type FeatureMapFlows } from "@/lib/wiki/reader/feature-map-flow";
import { chartLinkKey, linkStatesOf, type ResolvedLinks } from "@/lib/wiki/reader/feature-view-model";
import { FIXTURE_CHART_ID, featureMapFixture } from "@/test/feature-map";
import { FeatureMapNavigator, stopAt, type MapStop } from "./feature-map-navigator";
import { PANEL_TITLE_ID, DETAIL_TITLE_ID } from "./feature-dom-id";

const router = vi.hoisted(() => ({ refresh: vi.fn(), push: vi.fn() }));

// The linked Pages' own freshness comes from the sidebar's rollup.
vi.mock("@/lib/wiki/freshness/drift-client", () => ({
  readDriftRollup: async () => ({ ok: true, data: { "outline-pipeline": "stale" } }),
}));

vi.mock("next/navigation", () => ({
  usePathname: () => window.location.pathname,
  useRouter: () => router,
  useSearchParams: () => new URLSearchParams(window.location.search),
}));

const { map, domains, pages, features } = featureMapFixture();

const owner = { id: pages.chartOwner, title: "Planning run user states", url: `/wiki/x--${pages.chartOwner}` };
const outlinePage = {
  id: pages.plan,
  title: "Outline pipeline",
  url: `/wiki/outline-pipeline--${pages.plan}`,
  slug: "outline-pipeline",
};
const model = { id: FIXTURE_CHART_ID, task: "Plan and generate new Pages", states: [], transitions: [] } as unknown as StateChartModel;

/** The fixture's links as the server resolves them against a wiki that lost one Page. */
const links: ResolvedLinks = {
  pages: { [pageIdKey(pages.plan)]: outlinePage, [pageIdKey(pages.chartOwner)]: owner },
  charts: { [chartLinkKey(pages.chartOwner, FIXTURE_CHART_ID)]: { status: "ok", owner, model } },
};

/** Every level laid out once, as the server lays them out for one request. */
let flows: FeatureMapFlows;

const firstLevel: MapStop = { place: { domain: null, list: false, overview: false, open: [] }, featureId: null };

function Navigator(props: { initial?: MapStop; arrivalNotice?: React.ReactNode; verdicts?: MapVerdicts }) {
  return (
    <FeatureMapNavigator
      map={map}
      links={links}
      flows={flows}
      verdicts={props.verdicts ?? {}}
      initial={props.initial ?? firstLevel}
      failedBindings={[]}
      arrivalNotice={props.arrivalNotice}
    />
  );
}

const domainCard = (key: string) => document.querySelector<HTMLElement>(`a[data-domain-key="${key}"]`)!;
const featureCard = (id: string) => document.querySelector<HTMLElement>(`a[data-feature-id="${id}"]`)!;
const panelTitle = () => document.getElementById(PANEL_TITLE_ID);
const detailTitle = () => document.getElementById(DETAIL_TITLE_ID);

beforeAll(async () => {
  Element.prototype.scrollIntoView = vi.fn();
  flows = await layOutFeatureMapFlows(map, linkStatesOf(links));
});
beforeEach(() => {
  window.history.replaceState(null, "", "/wiki/features");
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  router.push.mockReset();
  router.refresh.mockReset();
});

describe("stopAt", () => {
  const search = (query = "") => new URLSearchParams(query);

  it("reads the first level and an open Feature domain from the map's own URL", () => {
    expect(stopAt(map, "/wiki/features", search())).toEqual(firstLevel);
    expect(stopAt(map, "/wiki/features", search(`domain=${domains.reading}`))).toEqual({
      place: { domain: domains.reading, list: false, overview: false, open: [] },
      featureId: null,
    });
  });

  it("reads a Feature the map holds from its own URL", () => {
    const url = new URL(featureWikiUrl(features.plan), "http://x");
    expect(stopAt(map, url.pathname, url.searchParams)?.featureId).toBe(features.plan.featureId);
  });

  it("leaves to the server a stale slug, a Feature the map does not hold, and any other URL", () => {
    expect(stopAt(map, `/wiki/features/old-name--${features.plan.featureId}`, search())).toBeNull();
    expect(stopAt(map, "/wiki/features/gone--F-ZZZZZZZZZZZZZZZZZZZZZZZZZZ", search())).toBeNull();
    expect(stopAt(map, "/wiki/features/a/b", search())).toBeNull();
    expect(stopAt(map, "/wiki/plan", search())).toBeNull();
  });
});

describe("FeatureMapNavigator", () => {
  it("opens a Feature domain in place at once, with no request to the server, and the URL follows", async () => {
    const push = vi.spyOn(window.history, "pushState");
    render(<Navigator />);
    expect(panelTitle()).toBeNull();

    await userEvent.click(domainCard(domains.growing));

    expect(panelTitle()).toHaveTextContent("Growing the wiki");
    expect(router.push).not.toHaveBeenCalled();
    expect(push).toHaveBeenLastCalledWith(null, "", featureMapWikiUrl({ domain: domains.growing }));
    expect(window.location.search).toBe(`?domain=${domains.growing}`);
  });

  it("opens a Feature beside its Feature domain's flow, from links resolved once, and names it in the title", async () => {
    window.history.replaceState(null, "", featureMapWikiUrl({ domain: domains.planning }));
    render(<Navigator initial={{ ...firstLevel, place: { ...firstLevel.place, domain: domains.planning } }} />);

    await userEvent.click(featureCard(features.plan.featureId));

    expect(detailTitle()).toHaveTextContent("Plan the next batch");
    expect(window.location.pathname).toBe(featureWikiUrl(features.plan));
    expect(document.title).toBe("Plan the next batch · Feature map");
    // Marked from the stop this view moved to, and read from the view built here, with what it shares.
    expect(featureCard(features.plan.featureId)).toHaveAttribute("aria-current", "true");
    expect(featureCard(features.build.featureId)).not.toHaveAttribute("aria-current");
    expect(screen.getAllByText("Outline pipeline").length).toBeGreaterThan(0);
  });

  it("goes back to the stop the URL names when the reader goes back", async () => {
    render(<Navigator />);
    await userEvent.click(domainCard(domains.reading));
    expect(panelTitle()).toHaveTextContent("Reading");

    act(() => {
      window.history.replaceState(null, "", "/wiki/features");
      window.dispatchEvent(new PopStateEvent("popstate"));
    });

    expect(panelTitle()).toBeNull();
    expect(document.title).toBe("Feature map");
  });

  it("goes up a level with Escape, in place", async () => {
    window.history.replaceState(null, "", featureMapWikiUrl({ domain: domains.reading }));
    render(<Navigator initial={{ ...firstLevel, place: { ...firstLevel.place, domain: domains.reading } }} />);
    expect(panelTitle()).toHaveTextContent("Reading");

    await userEvent.keyboard("{Escape}");

    expect(panelTitle()).toBeNull();
    expect(router.push).not.toHaveBeenCalled();
    expect(window.location.search).toBe("");
  });

  it("goes back to the list a Feature was opened from, onto its row, and to its Feature domain otherwise", async () => {
    window.history.replaceState(null, "", featureMapWikiUrl({ list: true }));
    render(<Navigator initial={{ place: { ...firstLevel.place, list: true }, featureId: null }} />);
    await act(async () => {});
    const row = () => document.querySelector<HTMLElement>("[data-list-feature]")!;
    const id = row().dataset.listFeature;
    await userEvent.click(row());
    expect(detailTitle()).toHaveFocus();
    // The Feature's own URL stays the one URL every link to it uses.
    expect(window.location.search).toBe("");
    expect(screen.getByRole("link", { name: "Close" }).getAttribute("href")).toBe(featureMapWikiUrl({ list: true }));

    await userEvent.keyboard("{Escape}");
    expect(window.location.search).toBe("?view=list");
    expect(document.activeElement).toBe(document.querySelector(`[data-list-feature="${id}"]`));
  });

  it("lets Escape close a Feature even if the browser has not taken its snapshot yet", async () => {
    const href = featureMapWikiUrl({ domain: domains.planning });
    window.history.replaceState(null, "", href);
    render(<Navigator initial={{ ...firstLevel, place: { ...firstLevel.place, domain: domains.planning } }} />);
    const original = Object.getOwnPropertyDescriptor(document, "startViewTransition");
    let snapshot!: () => void;
    const skipTransition = vi.fn();
    const start = vi.fn((update: () => void) => {
      snapshot = update;
      return { skipTransition, ready: Promise.resolve(), finished: new Promise(() => {}) };
    });
    Object.defineProperty(document, "startViewTransition", { configurable: true, value: start });
    try {
      const user = userEvent.setup();
      const card = featureCard(features.plan.featureId);
      await user.click(card);
      expect(start).toHaveBeenCalledOnce();
      await user.keyboard("{Escape}");
      expect(skipTransition).toHaveBeenCalled();
      act(() => snapshot());
      expect(detailTitle()).toBeNull();
      expect(card).toHaveFocus();
      expect(window.location.pathname + window.location.search).toBe(href);
      await user.keyboard("{Enter}");
      expect(detailTitle()).toHaveFocus();
      expect(start).toHaveBeenCalledOnce();
    } finally {
      if (original) Object.defineProperty(document, "startViewTransition", original);
      else Reflect.deleteProperty(document, "startViewTransition");
    }
  });

  it("lets a modified click open its own tab", async () => {
    const push = vi.spyOn(window.history, "pushState");
    render(<Navigator />);
    const user = userEvent.setup();

    await user.keyboard("{Control>}");
    await user.click(domainCard(domains.growing));
    await user.keyboard("{/Control}");

    expect(push).not.toHaveBeenCalled();
    expect(panelTitle()).toBeNull();
  });

  it("shows the stop the URL names when it mounts on a cached render of another (Back from a Page)", () => {
    // The router restores the render it cached for the first stop it served.
    window.history.replaceState(null, "", featureWikiUrl(features.plan));
    render(<Navigator />);

    expect(detailTitle()).toHaveTextContent("Plan the next batch");
  });

  it("takes the stop of each new render from the server, even one it served before (the header's link)", async () => {
    const { rerender } = render(<Navigator />);
    await userEvent.click(domainCard(domains.reading));
    expect(panelTitle()).toHaveTextContent("Reading");

    window.history.replaceState(null, "", "/wiki/features");
    rerender(<Navigator initial={{ ...firstLevel }} />);

    expect(panelTitle()).toBeNull();
  });

  it("asks the server for a map URL it cannot open when the reader goes back to it", async () => {
    render(<Navigator />);
    await userEvent.click(domainCard(domains.reading));

    act(() => {
      window.history.replaceState(null, "", "/wiki/features/gone--F-ZZZZZZZZZZZZZZZZZZZZZZZZZZ");
      window.dispatchEvent(new PopStateEvent("popstate"));
    });

    expect(router.refresh).toHaveBeenCalledTimes(1);
  });

  it("drops what the server said of the URL it was asked for once the reader moves", async () => {
    render(<Navigator arrivalNotice={<p>That Feature is gone.</p>} />);
    expect(screen.getByText("That Feature is gone.")).toBeInTheDocument();

    await userEvent.click(domainCard(domains.growing));

    expect(screen.queryByText("That Feature is gone.")).toBeNull();
  });

  describe("the map verdict", () => {
    const { plan, build } = features;
    const verdicts: MapVerdicts = {
      [plan.featureId]: {
        state: "stale",
        evidence: plan.evidence.map((entry, index) => ({
          reference: entry.reference,
          status: index === 0 ? "stale" : "fresh",
          reason: index === 0 ? "Changed since it was captured at commit 0123456789ab." : "Matches.",
        })),
      },
      [build.featureId]: { state: "fresh", evidence: [] },
    };

    it("audit: changing Features in the same flow detaches the previous approval", async () => {
      const update = {
        id: "plan-update", featureId: plan.featureId, name: plan.name,
        projectPath: "C:/repo", agent: { id: "codex", model: null, effort: null },
        phase: "complete", step: "review", baseRevision: "sha256:map-seen",
        usage: { calls: 1, promptTokens: 100, outputTokens: 20 },
        stale: [{ reference: "src/plan.ts#runBatch", reason: "Plan changed." }],
        proposal: { outcome: "still-true", reason: "Only Plan was checked.", draft: {}, change: null },
      };
      const decisions: string[] = [];
      vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).endsWith("/update/decision")) {
          decisions.push(JSON.parse(String(init?.body)).runId);
          return Response.json({ revision: "sha256:after" });
        }
        if (String(input).endsWith("/feature-map/update")) return Response.json({ run: update });
        return Response.json({});
      });
      try {
        window.history.replaceState(null, "", featureMapWikiUrl({ domain: domains.planning }));
        const both = { ...verdicts, [build.featureId]: { ...verdicts[plan.featureId]!, state: "stale" as const } };
        render(<Navigator verdicts={both} initial={{ ...firstLevel, place: { ...firstLevel.place, domain: domains.planning } }} />);
        await userEvent.click(featureCard(plan.featureId));
        const selectApprove = { name: "Approve and capture again" };
        expect(await screen.findByRole("button", selectApprove)).toBeVisible();
        await userEvent.click(featureCard(build.featureId));
        expect(detailTitle()).toHaveTextContent(build.name);
        const approve = screen.queryByRole("button", selectApprove);
        if (approve) await userEvent.click(approve);
        expect(decisions).not.toContain(update.id);
        expect(screen.queryByText(/Only Plan was checked/)).toBeNull();
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it("says what a Feature's own evidence reads on its level, and marks no box with it", async () => {
      window.history.replaceState(null, "", featureMapWikiUrl({ domain: domains.planning }));
      render(
        <Navigator verdicts={verdicts} initial={{ ...firstLevel, place: { ...firstLevel.place, domain: domains.planning } }} />,
      );
      // A box carries the Feature's name only.
      expect(featureCard(plan.featureId).querySelector("[data-evidence-state]")).toBeNull();

      await userEvent.click(featureCard(plan.featureId));

      expect(screen.getByText("Changed since it was captured at commit 0123456789ab.")).toBeInTheDocument();
    });

    it("shows a linked Page's own freshness apart from the Feature's evidence", async () => {
      window.history.replaceState(null, "", featureWikiUrl(plan));
      render(<Navigator verdicts={{ [plan.featureId]: { ...verdicts[plan.featureId]!, state: "fresh" } }} />);
      const pageState = await screen.findByText("Page Stale");
      expect(pageState.closest("[data-linked-page-state]")).toHaveAttribute("data-linked-page-state", "stale");
    });

    it("offers a Stale Feature an update and a Broken one a structural repair, each and never the other", async () => {
      window.history.replaceState(null, "", featureWikiUrl(plan));
      const { unmount } = render(<Navigator verdicts={verdicts} />);
      expect(await screen.findByRole("button", { name: "Update this Feature" })).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Repair this Feature" })).toBeNull();
      unmount();

      const broken = {
        ...verdicts[plan.featureId]!,
        state: "broken" as const,
        evidence: verdicts[plan.featureId]!.evidence.map((entry, index) =>
          index === 0 ? { ...entry, status: "broken" as const, reason: "The symbol is gone." } : entry,
        ),
      };
      render(<Navigator verdicts={{ [plan.featureId]: broken }} />);
      await userEvent.click(await screen.findByRole("button", { name: "Repair this Feature" }));
      expect(screen.queryByRole("button", { name: "Update this Feature" })).toBeNull();
      // A successor is any other Feature of the map.
      await userEvent.click(screen.getByRole("radio", { name: "Retire the Feature" }));
      expect(screen.getByRole("option", { name: build.name })).toBeInTheDocument();
      expect(screen.queryByRole("option", { name: plan.name })).toBeNull();
    });

    it("shows no evidence state for a Feature the server did not judge", () => {
      window.history.replaceState(null, "", featureWikiUrl(plan));
      render(<Navigator />);
      expect(document.querySelector("[data-selected-feature] [data-evidence-state]")).toBeNull();
    });
  });
});
