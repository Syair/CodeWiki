import { describe, expect, it } from "vitest";
import { render, screen, within } from "@testing-library/react";
import type { ProjectId } from "@/lib/wiki/placement/policy";
import type { MemberSearchResult } from "@/lib/wiki/workspace/workspace-search";
import { SearchResults, WorkspaceSearchForm } from "./workspace-search-view";

const FRONTEND = "01M7PK86KVDGX0ZMQ0XSJ84VEA" as ProjectId;
const BACKEND = "01M7PK86KVDGX0ZMQ0XSJ84VEB" as ProjectId;

const result = (over: Partial<MemberSearchResult> & { name: string }): MemberSearchResult => ({
  identity: `/repo/${over.name}`,
  checkout: over.projectId ? "pin-" + over.name : null,
  memberId: "member-" + over.name,
  features: [],
  charts: [],
  truncated: [],
  path: `/repo/${over.name}`,
  projectId: null,
  unopenable: null,
  gap: null,
  pages: [],
  capabilities: [],
  failures: [],
  ...over,
});

const page = (slug: string, title: string, over: Partial<MemberSearchResult["pages"][number]> = {}) => ({
  id: null,
  slug,
  pageTitle: title,
  heading: null,
  passage: `About ${title}`,
  missing: [],
  ...over,
});

describe("SearchResults", () => {
  it("groups results by member, in each member's own order, and says which member was not searched", () => {
    render(
      <SearchResults
        workspaceId="shop"
        query="checkout"
        members={[
          result({ name: "frontend", projectId: FRONTEND, pages: [page("cart-screen", "Cart screen", { id: "CART", heading: "Submitting" })] }),
          result({ name: "backend", projectId: BACKEND, pages: [page("orders-api", "Orders API"), page("payments", "Payments")] }),
          result({ name: "worker", gap: { kind: "source-missing", message: "Source root not found: /repo/worker" } }),
        ]}
      />,
    );
    expect(screen.getByRole("status")).toHaveTextContent("3 results for “checkout” in 2 of 3 members · 1 not searched");
    // Never one merged ranking: each member's hits stay in its own group, in its own order.
    const backend = screen.getByRole("region", { name: "Results in backend" });
    expect(within(backend).getAllByRole("link").map((link) => link.textContent)).toEqual([
      expect.stringContaining("Orders API"),
      expect.stringContaining("Payments"),
    ]);
    // The Search screen's h1 is followed by one h2 per member, with no level skipped.
    expect(screen.getAllByRole("heading", { level: 2 }).map((heading) => heading.textContent)).toEqual([
      "frontend",
      "backend",
      "worker",
    ]);
    const worker = screen.getByRole("region", { name: "Results in worker" });
    expect(within(worker).getByText(/Not searched\. Source root not found/)).toBeInTheDocument();
    const link = new URL((screen.getByRole("link", { name: /Cart screen/ }) as HTMLAnchorElement).href);
    expect(link.pathname).toBe("/w/shop/search/open");
    expect(Object.fromEntries(link.searchParams)).toEqual({
      m: "member-frontend", p: FRONTEND, to: `/p/${FRONTEND}/wiki/cart-screen--CART?h=Submitting`,
      c: "pin-frontend", q: "checkout",
    });
  });

  it("names the members with no hit in one line, after the ones with hits", () => {
    render(
      <SearchResults
        workspaceId="shop"
        query="checkout"
        members={[
          result({ name: "docs" }),
          result({ name: "backend", projectId: BACKEND, pages: [page("orders-api", "Orders API")] }),
          result({ name: "mobile" }),
          result({ name: "worker", failures: [{ search: "pages", message: "Page search failed" }] }),
        ]}
      />,
    );
    expect(screen.getAllByRole("region").map((region) => region.getAttribute("aria-label"))).toEqual([
      "Results in backend",
      "Results in worker",
    ]);
    expect(screen.getByText("No matches in docs, mobile.")).toBeVisible();
  });

  it("opens two projects' Pages of the same slug each in its own project", () => {
    render(
      <SearchResults
        workspaceId="shop"
        query="readme"
        members={[
          result({ name: "frontend", projectId: FRONTEND, pages: [page("readme", "Readme")] }),
          result({ name: "backend", projectId: BACKEND, pages: [page("readme", "Readme")] }),
        ]}
      />,
    );
    const hrefs = ["frontend", "backend"].map((name) =>
      within(screen.getByRole("region", { name: `Results in ${name}` })).getByRole("link").getAttribute("href"),
    );
    expect(hrefs.map(h => new URL(h!, location.href).searchParams.get("to"))).toEqual([
      `/p/${FRONTEND}/wiki/readme`, `/p/${BACKEND}/wiki/readme`,
    ]);
  });

  it("says why a member's hits cannot be opened, and does not link them", () => {
    const unopenable = "This wiki has no Project id yet, so its results cannot be opened under it.";
    render(
      <SearchResults
        workspaceId="shop"
        query="checkout"
        members={[result({ name: "backend", unopenable, pages: [page("orders-api", "Orders API")] })]}
      />,
    );
    const backend = screen.getByRole("region", { name: "Results in backend" });
    expect(within(backend).getByText(new RegExp(`Results cannot be opened\\. ${unopenable}`))).toBeInTheDocument();
    expect(within(backend).getByText("Orders API")).toBeInTheDocument();
    expect(within(backend).queryByRole("link")).toBeNull();
  });
});

describe("WorkspaceSearchForm", () => {
  it("is a GET form onto the Workspace's Search screen, with the query it answers filled in", () => {
    render(<WorkspaceSearchForm workspace={{ id: "..", name: "Dots" }} query="cart" idPrefix="s" />);
    const form = screen.getByRole("search");
    expect(form).toHaveAttribute("method", "get");
    // The dot-segment id keeps its own path segment.
    expect(form).toHaveAttribute("action", "/w/~../search");
    const field = within(form).getByRole("searchbox", { name: "Search every member’s wiki" });
    expect(field).toHaveAttribute("name", "q");
    expect(field).toHaveValue("cart");
  });
});
