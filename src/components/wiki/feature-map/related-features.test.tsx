import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { featuresLinkingPage } from "@/lib/wiki/feature-map/outline";
import { FIXTURE_CHART_ID, featureMapFixture } from "@/test/feature-map";
import { RelatedFeatures } from "./related-features";

vi.mock("next/navigation", () => ({ usePathname: () => "/wiki/a-page", useRouter: () => ({}) }));

const { map, pages, features } = featureMapFixture();
afterEach(cleanup);

const block = () => screen.queryByRole("region", { name: "Related Features" });
const page = (id: keyof typeof pages) => ({ id: pages[id], title: "A Page" });

describe("RelatedFeatures", () => {
  it("lists every Feature that links the Page, each leading to the Feature on the map", () => {
    render(
      <RelatedFeatures
        page={page("reader")}
        links={featuresLinkingPage(map, pages.reader)}
        returnTo={null}
      />,
    );

    const links = within(block()!).getAllByRole("link");
    expect(links.map((link) => [link.textContent, link.getAttribute("href")])).toEqual([
      ["Read a Page", `/wiki/features/read-a-page--${features.read.featureId}`],
      ["Regenerate a Page", `/wiki/features/regenerate-a-page--${features.regenerate.featureId}`],
    ]);
    expect(screen.queryByText(/Back to/)).toBeNull();
  });

  it("offers the way back to the Feature a reader came from, and keeps the others", () => {
    render(
      <RelatedFeatures
        page={page("reader")}
        links={featuresLinkingPage(map, pages.reader)}
        returnTo={features.regenerate}
      />,
    );

    expect(
      screen.getByRole("link", { name: "Back to Regenerate a Page" }).getAttribute("href"),
    ).toBe(`/wiki/features/regenerate-a-page--${features.regenerate.featureId}`);
    expect(screen.getByRole("link", { name: "Read a Page" })).toBeTruthy();
    expect(screen.getByText("You came from here.")).toBeTruthy();
  });

  it("names the State chart a Feature links on the Page, with that Feature as the way back", () => {
    render(
      <RelatedFeatures
        page={page("chartOwner")}
        links={featuresLinkingPage(map, pages.chartOwner)}
        returnTo={null}
      />,
    );

    const charts = screen.getAllByRole("link", { name: FIXTURE_CHART_ID });
    expect(charts.map((link) => link.getAttribute("href"))).toEqual([
      `/wiki/a-page--${pages.chartOwner}/chart/${FIXTURE_CHART_ID}?feature=${features.build.featureId}`,
      `/wiki/a-page--${pages.chartOwner}/chart/${FIXTURE_CHART_ID}?feature=${features.plan.featureId}`,
    ]);
  });

  it("shows nothing for a Page that no Feature links, and invents no parent", () => {
    const { container } = render(
      <RelatedFeatures page={page("deleted")} links={[]} returnTo={null} />,
    );
    expect(container.innerHTML).toBe("");
  });

  it("says so when the Feature a reader came from is not on the map any more", () => {
    render(
      <RelatedFeatures
        page={page("reader")}
        links={featuresLinkingPage(map, pages.reader)}
        returnTo={null}
        returnGone="01KVVYDKKCYH7BVQH2V7XA6S06"
      />,
    );
    expect(screen.getByRole("status").textContent).toMatch(/moved or was\s+removed/);
    expect(screen.queryByText(/Back to/)).toBeNull();
    // The Features that do link the Page are still listed.
    expect(screen.getByRole("link", { name: "Read a Page" })).toBeTruthy();
  });

  it("still offers the way back on a Page the Feature does not link", () => {
    render(<RelatedFeatures page={page("deleted")} links={[]} returnTo={features.read} />);
    expect(screen.getByRole("link", { name: "Back to Read a Page" })).toBeTruthy();
    expect(screen.getByText("No Feature on the Feature map links this Page.")).toBeTruthy();
  });
});
