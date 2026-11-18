import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, renderHook, screen } from "@testing-library/react";

const nav = vi.hoisted(() => ({
  pathname: "/wiki/plan",
  router: { push: vi.fn(), replace: vi.fn(), prefetch: vi.fn(), refresh: vi.fn() },
}));

vi.mock("next/navigation", () => ({
  usePathname: () => nav.pathname,
  useRouter: () => nav.router,
}));

import { Link, scopedHref, useRouter, useWikiPathname } from "./project-link";

const PROJECT = "01KVVYDKKCYH7BVQH2V7XA6S04";

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("the link layer", () => {
  it("keeps a /wiki link inside the project the tab's URL names", () => {
    nav.pathname = `/p/${PROJECT}/wiki/plan`;
    render(<Link href="/wiki/drift?all=1#top">Drift</Link>);

    expect(screen.getByRole("link", { name: "Drift" })).toHaveAttribute(
      "href",
      `/p/${PROJECT}/wiki/drift?all=1#top`,
    );
  });

  it("leaves every link as written on a legacy URL, which names no project", () => {
    nav.pathname = "/wiki/plan";
    render(<Link href="/wiki/drift">Drift</Link>);

    expect(screen.getByRole("link", { name: "Drift" })).toHaveAttribute("href", "/wiki/drift");
  });

  it("does not turn a URL outside the reader into a reader URL", () => {
    nav.pathname = `/p/${PROJECT}/wiki/plan`;
    render(
      <>
        <Link href="/">Home</Link>
        <Link href="/wikis">Elsewhere</Link>
        <Link href="https://example.test/wiki/x">Outside</Link>
      </>,
    );

    expect(screen.getByRole("link", { name: "Home" })).toHaveAttribute("href", "/");
    expect(screen.getByRole("link", { name: "Elsewhere" })).toHaveAttribute("href", "/wikis");
    expect(screen.getByRole("link", { name: "Outside" })).toHaveAttribute(
      "href",
      "https://example.test/wiki/x",
    );
  });

  it("scopes what the router navigates to, and passes the rest of the call through", () => {
    nav.pathname = `/p/${PROJECT}/wiki/plan`;
    const { result } = renderHook(() => useRouter());

    result.current.push("/wiki/coverage");
    result.current.replace("/wiki/ask", { scroll: false });
    result.current.push("/");
    result.current.refresh();

    expect(nav.router.push).toHaveBeenNthCalledWith(1, `/p/${PROJECT}/wiki/coverage`);
    expect(nav.router.replace).toHaveBeenCalledWith(`/p/${PROJECT}/wiki/ask`, { scroll: false });
    expect(nav.router.push).toHaveBeenNthCalledWith(2, "/");
    expect(nav.router.refresh).toHaveBeenCalledOnce();
  });

  it("reports the tab's path inside its project, whichever tree serves it", () => {
    nav.pathname = `/p/${PROJECT}/wiki/coverage/map`;
    expect(renderHook(() => useWikiPathname()).result.current).toBe("/wiki/coverage/map");

    nav.pathname = "/wiki/coverage/map";
    expect(renderHook(() => useWikiPathname()).result.current).toBe("/wiki/coverage/map");
  });

  it("scopes by an explicit project for a caller that is not in a tab", () => {
    expect(scopedHref(null, "/wiki/plan")).toBe("/wiki/plan");
    expect(scopedHref(PROJECT as never, "/wiki")).toBe(`/p/${PROJECT}/wiki`);
  });
});
