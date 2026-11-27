import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { compilePageWithComponents } from "@/lib/wiki/page/compile-core";
import type { PageId } from "@/lib/wiki/page/id-format";
import type { StateChartModel } from "@/lib/wiki/page/state-chart";
import type { RefStatus } from "@/lib/drift/classify";
import { chartEvidence } from "@/lib/wiki/reader/chart-evidence";
import { featureMapFixture } from "@/test/feature-map";
import { stateChartPage } from "@/test/state-chart-page";
import { StateChartUnavailable } from "./state-chart-unavailable";
import { StateChartView, stateDomId, transitionDomId } from "./state-chart-view";

vi.mock("next/navigation", () => ({ usePathname: () => "/wiki", useRouter: () => ({}) }));
// The drawing is rendered in the browser by Mermaid; here only its source matters.
vi.mock("@/components/mdx/Mermaid", () => ({
  Mermaid: ({ chart, caption }: { chart: string; caption?: string }) => (
    <figure data-testid="diagram" data-chart={chart}>
      <figcaption>{caption}</figcaption>
    </figure>
  ),
}));

const OWNER_ID = "01KVVYDKKCYH7BVQH2V7XA6S05" as PageId;
const owner = { id: OWNER_ID, title: "Sign-in", url: `/wiki/sign-in--${OWNER_ID}` };
const { features } = featureMapFixture();

let model: StateChartModel;

beforeAll(async () => {
  Element.prototype.scrollIntoView = vi.fn();
  // The chart as the gate reads it out of a Page, not a hand-built object.
  const compiled = await compilePageWithComponents(stateChartPage(), {
    Citation: () => null,
    StateChart: () => null,
  } as never);
  [model] = compiled.stateCharts;
});
afterEach(cleanup);

/** The owner Page's verdict on its two Citations, read onto the chart. */
function judged(statuses: Partial<Record<"login" | "logout", RefStatus>>, state: RefStatus = "fresh") {
  return chartEvidence(model, {
    state,
    refs: Object.entries(statuses).map(([symbol, status]) => ({
      ref: { kind: "symbol" as const, path: "src/auth.ts", symbol },
      status,
      reason: `${symbol} reads ${status}.`,
    })),
  });
}

function renderChart(props: Partial<Parameters<typeof StateChartView>[0]> = {}) {
  return render(
    <StateChartView
      model={model}
      owner={owner}
      focus={null}
      returnTo={null}
      features={[]}
      evidence={judged({ login: "fresh", logout: "fresh" })}
      {...props}
    />,
  );
}

describe("a State chart at its own URL", () => {
  it("shows the task, the states and the transition table of the one model", () => {
    renderChart();

    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Sign in to the app");
    expect(screen.getByText("Visitor")).toBeTruthy();
    for (const state of model.states) expect(screen.getByText(state.label)).toBeTruthy();

    const table = screen.getByRole("table", { name: "Transitions of Sign in to the app" });
    const rows = within(table).getAllByRole("row").slice(1);
    expect(rows).toHaveLength(model.transitions.length);
    expect(within(rows[0]).getByText("Submits the form")).toBeTruthy();
    expect(within(rows[0]).getByText("Both fields are filled")).toBeTruthy();
    expect(within(rows[0]).getByText("src/auth.ts#login")).toBeTruthy();
    expect(screen.getByText("What the visitor sees when the network drops mid-check.")).toBeTruthy();
    expect(screen.getByText("Single sign-on.")).toBeTruthy();
  });

  it("opens the source an evidence key of a transition names", async () => {
    const fetchMock = vi.fn(async () =>
      Response.json({
        path: "src/auth.ts",
        body: "export function login() {}",
        startLine: 1,
        endLine: 1,
        totalLines: 1,
        truncated: false,
        editorUri: "vscode://file/src/auth.ts",
        linesHtml: null,
        citedBy: [],
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    renderChart();
    const table = screen.getByRole("table", { name: "Transitions of Sign in to the app" });
    const [first] = within(table).getAllByRole("row").slice(1);

    await userEvent.click(within(first).getByRole("button", { name: "Open the source of src/auth.ts#login" }));

    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("login")).toBeTruthy();
    const [url] = fetchMock.mock.calls[0] as unknown as [string];
    expect(url).toContain("/api/source?");
    expect(url).toContain("path=src%2Fauth.ts");
    expect(url).toContain("symbol=login");
    vi.unstubAllGlobals();
  });

  it("draws the diagram from the same model and says the lists are its text", () => {
    renderChart();
    const diagram = screen.getByTestId("diagram");
    expect(diagram.getAttribute("data-chart")).toContain('s1(["checking"])');
    expect(diagram.textContent).toMatch(/3 states and 3 transitions.*say the same in text/);
  });

  it("gives every state and every transition a stable DOM id", () => {
    const { container } = renderChart();
    for (const state of model.states) {
      expect(container.querySelector(`#${stateDomId(state.id)}`)).not.toBeNull();
    }
    for (const transition of model.transitions) {
      expect(container.querySelector(`#${transitionDomId(transition.id)}`)).not.toBeNull();
    }
    expect(stateDomId("checking")).toBe("state-checking");
    expect(transitionDomId("submit")).toBe("transition-submit");
  });

  it("marks the state the URL names, in the list and in the diagram", () => {
    const { container } = renderChart({ focus: { kind: "state", id: "checking" } });

    expect(container.querySelector("#state-checking")?.getAttribute("aria-current")).toBe("true");
    expect(container.querySelectorAll("[aria-current]")).toHaveLength(1);
    expect(screen.getByTestId("diagram").getAttribute("data-chart")).toContain("class s1 focus");
    expect(Element.prototype.scrollIntoView).toHaveBeenCalled();
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("marks the transition the URL names", () => {
    const { container } = renderChart({ focus: { kind: "transition", id: "reject" } });
    expect(container.querySelector("#transition-reject")?.getAttribute("aria-current")).toBe("true");
    expect(container.querySelectorAll("[aria-current]")).toHaveLength(1);
    expect(screen.getByTestId("diagram").getAttribute("data-chart")).toContain("linkStyle 3");
  });

  it("shows the whole chart and says so when the URL names an element the chart does not hold", () => {
    const { container } = renderChart({ focus: { kind: "transition", id: "cancel" } });

    expect(screen.getByRole("status").textContent).toMatch(/holds no transition cancel/);
    expect(container.querySelectorAll("[aria-current]")).toHaveLength(0);
    expect(screen.getAllByRole("row")).toHaveLength(model.transitions.length + 1);
  });

  it("always leads to the owner Page, and to the Feature map when no Feature was named", () => {
    renderChart();
    const ways = within(screen.getByRole("navigation", { name: "Where this State chart belongs" }));
    expect(ways.getByRole("link", { name: "Owner Page: Sign-in" }).getAttribute("href")).toBe(owner.url);
    expect(ways.getByRole("link", { name: "Feature map" }).getAttribute("href")).toBe("/wiki/features");
  });

  it("leads back to the Feature a reader came from, and keeps it on every link inside the chart", () => {
    renderChart({ returnTo: features.plan });
    const back = screen.getByRole("link", { name: "Back to Plan the next batch" });
    expect(back.getAttribute("href")).toBe(
      `/wiki/features/plan-the-next-batch--${features.plan.featureId}`,
    );
    expect(screen.getByRole("link", { name: "Owner Page: Sign-in" }).getAttribute("href")).toBe(
      `${owner.url}?feature=${features.plan.featureId}`,
    );
    const stateLink = within(document.getElementById("state-checking")!).getByRole("link");
    expect(stateLink.getAttribute("href")).toBe(
      `${owner.url}/chart/sign-in?state=checking&feature=${features.plan.featureId}`,
    );
  });

  it("lists every Feature that links the chart, whichever one the reader came from", () => {
    renderChart({ returnTo: features.plan, features: [features.build, features.plan] });
    const names = [features.build.name, features.plan.name];
    for (const name of names) expect(screen.getByRole("link", { name })).toBeTruthy();
  });

  it("says so when no Feature links the chart", () => {
    renderChart();
    expect(screen.getByText("No Feature on the Feature map links this chart.")).toBeTruthy();
  });
});

describe("a State chart that cannot be read", () => {
  it("says the owner Page is not in the wiki, and names the id the link held", () => {
    render(
      <StateChartUnavailable
        resolution={{ status: "owner-missing" }}
        chartId="sign-in"
        ownerPageId={OWNER_ID}
        returnTo={features.plan}
      />,
    );
    expect(screen.getByRole("heading", { level: 1 }).textContent).toMatch(/is not in this wiki/);
    expect(screen.getByText(OWNER_ID)).toBeTruthy();
    // The way back survives a chart that is gone.
    expect(screen.getByRole("link", { name: "Back to Plan the next batch" })).toBeTruthy();
    expect(screen.queryByRole("link", { name: /Owner Page/ })).toBeNull();
  });

  it("sends the reader to the owner Page when that Page is malformed, with what is wrong", () => {
    render(
      <StateChartUnavailable
        resolution={{ status: "owner-malformed", owner, errors: ["Unknown component <Rogue>"] }}
        chartId="sign-in"
        ownerPageId={OWNER_ID}
        returnTo={null}
      />,
    );
    expect(screen.getByRole("heading", { level: 1 }).textContent).toMatch(/cannot be read/);
    expect(screen.getByText("Unknown component <Rogue>")).toBeTruthy();
    expect(screen.getByRole("link", { name: "the Page" }).getAttribute("href")).toBe(owner.url);
  });

  it("lists the charts the Page does hold when it holds no chart of that id", () => {
    render(
      <StateChartUnavailable
        resolution={{ status: "chart-missing", owner, held: ["sign-in"] }}
        chartId="sign-out"
        ownerPageId={OWNER_ID}
        returnTo={null}
      />,
    );
    expect(screen.getByRole("heading", { level: 1 }).textContent).toMatch(/holds no State chart/);
    expect(screen.getByRole("link", { name: "sign-in" }).getAttribute("href")).toBe(
      `${owner.url}/chart/sign-in`,
    );
  });
});

describe("the evidence a State chart rests on", () => {
  // submit and reject cite login; accept cites login and logout.
  it("marks the transitions and states on Stale evidence, the same in the diagram and the table", () => {
    renderChart({ evidence: judged({ login: "fresh", logout: "stale" }, "stale") });

    const row = (id: string) => document.getElementById(transitionDomId(id))!;
    expect(within(row("accept")).getAllByText("Stale")[0]!.dataset.chartEvidence).toBe("stale");
    expect(within(row("accept")).getByText(/logout reads stale\./)).toBeTruthy();
    expect(within(row("submit")).getByText("Fresh")).toBeTruthy();

    const chart = screen.getByTestId("diagram").dataset.chart!;
    expect(chart).toContain('|"accept · Stale"|');
    expect(chart).not.toContain("submit · ");
    expect(chart).toContain('s1(["checking · Stale"])');
    expect(chart).toContain('s2((("signed-in · Stale")))');
    expect(within(document.getElementById(stateDomId("checking"))!).getByText("Stale")).toBeTruthy();
    expect(within(document.getElementById(stateDomId("form"))!).queryByText("Stale")).toBeNull();
  });

  it("marks a transition whose key no longer resolves Broken", () => {
    renderChart({ evidence: judged({ login: "broken", logout: "fresh" }, "broken") });
    const chart = screen.getByTestId("diagram").dataset.chart!;
    expect(chart).toContain('|"submit · Broken"|');
    expect(chart).toContain('|"reject · Broken"|');
    expect(within(document.getElementById(transitionDomId("submit"))!).getAllByText("Broken")[0]).toBeTruthy();
  });

  it("says which transitions the owner Page's Stale evidence concerns, and opens its freshness in one step", () => {
    renderChart({ evidence: judged({ login: "fresh", logout: "stale" }, "stale") });
    const notice = document.querySelector<HTMLElement>("[data-chart-evidence-notice]")!;
    expect(notice.textContent).toContain("The owner Page reads Stale.");
    expect(notice.textContent).toContain("1 of 3 transitions rest on evidence it judges Stale or Broken: accept.");
    const open = within(notice).getByRole("link", { name: "Open the owner Page's freshness" });
    expect(open.getAttribute("href")).toContain(`${owner.url.split("/").at(-1)}?freshness=open`);
  });

  it("names the first ten marked transitions and leaves the rest to the table", () => {
    const evidence = judged({ login: "stale", logout: "stale" }, "stale");
    const marked = Array.from({ length: 12 }, (_, index) => `t-${index}`);
    const extra = Object.fromEntries(marked.map((id) => [id, { status: "stale" as const, keys: [] }]));
    renderChart({ evidence: { ...evidence, marked, transitions: { ...evidence.transitions, ...extra } } });
    const notice = document.querySelector<HTMLElement>("[data-chart-evidence-notice]")!;
    expect(within(notice).getAllByRole("link")).toHaveLength(11);
    expect(notice.textContent).toContain("t-9, and 2 more, each marked in the table below.");
  });

  it("says when the owner Page is Stale on evidence no transition rests on", () => {
    renderChart({ evidence: chartEvidence(model, { state: "stale", refs: [] }) });
    expect(document.querySelector("[data-chart-evidence-notice]")!.textContent).toContain(
      "None of this chart's transitions rests on the evidence that moved.",
    );
  });

  it("shows a transition none of whose keys the Page judged as having no evidence, not as Fresh", () => {
    renderChart({ evidence: judged({ logout: "fresh" }) });
    const submit = document.getElementById(transitionDomId("submit"))!;
    expect(within(submit).getByText("No evidence").dataset.chartEvidence).toBe("none");
    expect(within(submit).queryByText("Fresh")).toBeNull();
  });

  it("shows no notice and no mark while the owner Page's evidence holds", () => {
    renderChart();
    expect(document.querySelector("[data-chart-evidence-notice]")).toBeNull();
    expect(screen.getByTestId("diagram").dataset.chart).not.toMatch(/· (Stale|Broken)/);
  });

  it("says the marks are missing when the owner Page's freshness could not be read", () => {
    renderChart({ evidence: null });
    const notice = document.querySelector("[data-chart-evidence-notice='unread']")!;
    expect(notice.textContent).toContain("could not be read, so no transition is marked");
    expect(document.querySelector("[data-chart-evidence]")).toBeNull();
  });
});
