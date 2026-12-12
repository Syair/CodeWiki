import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { PageSummary } from "@/lib/wiki/store/read";
import { STATE_LABEL } from "./vocab";

// The sidebar reads the active route to highlight a row, and polls two endpoints
// for freshness dots and the "Resume planning" affordance. Neither is what these
// cases are about, so both are stubbed to something inert.
const pathname = vi.hoisted(() => ({ current: "/wiki/auth-flow" }));
vi.mock("next/navigation", () => ({
  usePathname: () => pathname.current,
  useRouter: () => ({ push: vi.fn() }),
}));

import { WikiSidebar } from "./sidebar";
import { CorpusRevision } from "./corpus-revision";
import { LinkedPageState } from "./feature-map/linked-page-state";
import { resetOutlineStateFeed } from "@/lib/wiki/planning/planning-client";

const PAGES: PageSummary[] = [
  {
    slug: "auth-flow",
    title: "Auth flow",
    type: "flow",
    generatedAt: "2026-07-01T00:00:00.000Z",
    id: "p-auth",
    parent: null,
  },
  {
    slug: "token-refresh",
    title: "Token refresh",
    type: "concept",
    generatedAt: "2026-07-01T00:00:00.000Z",
    id: "p-token",
    parent: "p-auth",
  },
  {
    slug: "audit-log",
    title: "Audit log",
    type: "module",
    generatedAt: "2026-07-01T00:00:00.000Z",
    id: "p-audit",
    parent: "p-token",
  },
  {
    slug: "billing-flow",
    title: "Billing flow",
    type: "flow",
    generatedAt: "2026-07-01T00:00:00.000Z",
    id: "p-billing",
    parent: null,
  },
];

beforeEach(() => {
  // The state feed is a module singleton: start each case with no answer.
  resetOutlineStateFeed();
  pathname.current = "/wiki/auth-flow";
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.startsWith("/api/drift")) {
        return new Response(JSON.stringify({ pages: [] }), { status: 200 });
      }
      if (url.startsWith("/api/outline/state")) {
        return new Response(JSON.stringify({ phase: "idle" }), { status: 200 });
      }
      return new Response("{}", { status: 200 });
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/** The drawer's trigger, which only exists on the small-screen bar. */
function openButton(): HTMLElement {
  return screen.getByRole("button", { name: /browse wiki/i });
}

/** The `<aside>` that is the column on desktop and the drawer below `md`. */
function nav(): HTMLElement {
  const el = document.getElementById("wiki-navigation");
  if (!el) throw new Error("sidebar aside not rendered");
  return el;
}

/**
 * Below `md` the sidebar is `hidden` and this drawer is the *only* way to reach
 * the page forest, the view switcher, and the freshness legend (AUD-003). The
 * cases below are about it behaving like a dialog rather than a div that
 * happens to appear — that is what makes it usable by keyboard, and it is the
 * part a later styling change is most likely to quietly break.
 */
describe("WikiSidebar small-screen drawer", () => {
  it("opens as a modal dialog and moves focus into it", async () => {
    const user = userEvent.setup();
    render(<WikiSidebar pages={PAGES} />);

    expect(openButton()).toHaveAttribute("aria-expanded", "false");

    await user.click(openButton());

    const panel = nav();
    expect(panel).toHaveAttribute("role", "dialog");
    expect(panel).toHaveAttribute("aria-modal", "true");
    // Named, or a screen reader announces an unlabelled dialog.
    expect(panel).toHaveAttribute("aria-label", "Wiki navigation");
    expect(openButton()).toHaveAttribute("aria-expanded", "true");
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Close wiki navigation" }),
      ).toHaveFocus(),
    );
  });

  it("closes on Escape wherever focus sits", async () => {
    const user = userEvent.setup();
    render(<WikiSidebar pages={PAGES} />);
    await user.click(openButton());

    await user.keyboard("{Escape}");

    await waitFor(() => expect(nav()).not.toHaveAttribute("role", "dialog"));
    expect(openButton()).toHaveAttribute("aria-expanded", "false");
  });

  it("closes when a page link is followed", async () => {
    // The drawer covers the content it navigates to, so leaving it open after a
    // tap would hide the page the user just asked for.
    const user = userEvent.setup();
    render(<WikiSidebar pages={PAGES} />);
    await user.click(openButton());

    await user.click(screen.getByRole("link", { name: /token refresh/i }));

    await waitFor(() => expect(nav()).not.toHaveAttribute("role", "dialog"));
  });

  it("locks the page behind the drawer and restores scrolling after", async () => {
    const user = userEvent.setup();
    render(<WikiSidebar pages={PAGES} />);

    await user.click(openButton());
    expect(document.body.style.overflow).toBe("hidden");

    await user.keyboard("{Escape}");
    await waitFor(() => expect(document.body.style.overflow).not.toBe("hidden"));
  });

  it("keeps the desktop column and its resize handle", async () => {
    // The drawer shares one element with the desktop column, so a regression
    // there would take the resizable sidebar with it.
    render(<WikiSidebar pages={PAGES} />);

    expect(nav().tagName).toBe("ASIDE");
    expect(nav()).not.toHaveAttribute("role", "dialog");
    expect(
      screen.getByRole("separator", { name: "Resize sidebar" }),
    ).toBeInTheDocument();
  });

  it("still lists every page and the view switcher while open", async () => {
    const user = userEvent.setup();
    render(<WikiSidebar pages={PAGES} />);
    await user.click(openButton());

    const panel = nav();
    for (const page of PAGES) {
      expect(
        screen.getByRole("link", { name: new RegExp(page.title, "i") }),
      ).toBeInTheDocument();
    }
    expect(panel).toContainElement(
      screen.getByRole("link", { name: /plan pages/i }),
    );
    expect(panel).toContainElement(screen.getByRole("link", { name: /drift/i }));
  });

  it("leaves the Workspace entry to the project switcher", async () => {
    // A Workspace groups projects, so it opens from the header's project
    // switcher, not from one project's wiki (COD-272).
    const user = userEvent.setup();
    render(<WikiSidebar pages={PAGES} />);
    await user.click(openButton());

    expect(screen.queryByRole("link", { name: /workspace/i })).not.toBeInTheDocument();
  });
});

describe("WikiSidebar page tree controls", () => {
  it("uses a separate, larger disclosure button from the page link", async () => {
    const user = userEvent.setup();
    render(<WikiSidebar pages={PAGES} />);

    const collapse = screen.getByRole("button", {
      name: "Collapse Auth flow section",
    });
    expect(screen.queryByRole("heading", { name: "Pages" })).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Collapse all page sections" }),
    ).toHaveClass("size-6");
    expect(collapse).toHaveClass("size-6");
    expect(collapse).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("link", { name: /auth flow/i })).toBeInTheDocument();

    await user.click(collapse);

    expect(collapse).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("link", { name: /token refresh/i })).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: /auth flow/i })).toHaveAttribute(
      "href",
      expect.stringContaining("auth-flow"),
    );
  });

  it("filters matching pages while keeping their ancestor path visible", async () => {
    const user = userEvent.setup();
    render(<WikiSidebar pages={PAGES} />);

    await user.type(screen.getByRole("textbox", { name: "Filter pages" }), "audit");

    expect(screen.getByRole("link", { name: /audit log/i })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /token refresh/i })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /auth flow/i })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /billing flow/i })).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Collapse Auth flow section" }),
    ).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("1 match")).toBeInTheDocument();
  });

  it("restores the prior collapse state when a filter is cleared", async () => {
    const user = userEvent.setup();
    render(<WikiSidebar pages={PAGES} />);

    await user.click(
      screen.getByRole("button", { name: "Collapse Auth flow section" }),
    );
    await user.type(screen.getByRole("textbox", { name: "Filter pages" }), "audit");
    expect(screen.getByRole("link", { name: /audit log/i })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Clear page filter" }));

    expect(screen.queryByRole("link", { name: /audit log/i })).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Expand Auth flow section" }),
    ).toHaveAttribute("aria-expanded", "false");
  });

  it("reports when the page filter has no matches", async () => {
    const user = userEvent.setup();
    render(<WikiSidebar pages={PAGES} />);

    await user.type(screen.getByRole("textbox", { name: "Filter pages" }), "missing");

    expect(screen.getByRole("status")).toHaveTextContent("No pages match");
    expect(screen.getByRole("status")).toHaveTextContent("missing");
  });

  it("collapses and expands all branches while keeping the active path open", async () => {
    const user = userEvent.setup();
    pathname.current = "/wiki/audit-log";
    render(<WikiSidebar pages={PAGES} />);

    await user.click(
      screen.getByRole("button", { name: "Collapse all page sections" }),
    );

    expect(
      screen.getByRole("button", { name: "Collapse Auth flow section" }),
    ).toHaveAttribute("aria-expanded", "true");
    expect(
      screen.getByRole("button", { name: "Collapse Token refresh section" }),
    ).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("link", { name: /audit log/i })).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(
      screen.getByRole("button", { name: "Expand all page sections" }),
    ).toBeInTheDocument();

    await user.click(
      screen.getByRole("button", { name: "Expand all page sections" }),
    );

    expect(
      screen.getByRole("button", { name: "Collapse all page sections" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /token refresh/i })).toBeInTheDocument();
  });
});

describe("WikiSidebar freshness legend", () => {
  it("drops old badges on a new revision, then retries sidebar and linked Page together", async () => {
    const user = userEvent.setup();
    const held = Promise.withResolvers<Response>();
    let reads = 0;
    vi.mocked(globalThis.fetch).mockImplementation(async input => {
      if (!String(input).startsWith("/api/drift")) return Response.json({ phase: "idle" });
      reads++;
      if (reads === 2) return held.promise;
      return Response.json({ pages: [{ slug: "auth-flow", state: reads === 1 ? "fresh" : "stale" }] });
    });
    const reader = (revision: string) => (
      <CorpusRevision value={revision}>
        <WikiSidebar pages={PAGES} />
        <LinkedPageState slug="auth-flow" />
      </CorpusRevision>
    );
    const { rerender } = render(reader("north-v1"));
    expect(await screen.findByText("Page Fresh")).toBeVisible();
    expect(screen.getByText(STATE_LABEL.fresh)).toBeVisible();
    expect(reads).toBe(1);
    rerender(reader("north-v2"));
    expect(screen.queryByText("Page Fresh")).toBeNull();
    expect(screen.queryByText(STATE_LABEL.fresh)).toBeNull();
    held.resolve(new Response(null, { status: 503 }));
    const retry = await screen.findByRole("button", { name: "Retry freshness" });
    expect(screen.queryByText("Page Fresh")).toBeNull();
    expect(screen.queryByText(STATE_LABEL.fresh)).toBeNull();
    expect(reads).toBe(2);
    await user.click(retry);
    expect(await screen.findByText("Page Stale")).toBeVisible();
    expect(screen.getByText(STATE_LABEL.stale)).toBeVisible();
    expect(reads).toBe(3);
  });

  it("does not show inactive freshness states", async () => {
    vi.mocked(globalThis.fetch).mockImplementation(async (input) => {
      const url = String(input);
      if (url.startsWith("/api/drift")) {
        return new Response(
          JSON.stringify({
            pages: PAGES.map((page) => ({ slug: page.slug, state: "fresh" })),
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ phase: "idle" }), { status: 200 });
    });

    render(<WikiSidebar pages={PAGES} />);

    await waitFor(() =>
      expect(screen.getByText(STATE_LABEL.fresh)).toBeInTheDocument(),
    );
    expect(screen.queryByText(STATE_LABEL.stale)).not.toBeInTheDocument();
    expect(screen.queryByText(STATE_LABEL.broken)).not.toBeInTheDocument();
    expect(screen.queryByText(STATE_LABEL.unknown)).not.toBeInTheDocument();
  });

  it("shows a legend entry when a page has that freshness state", async () => {
    vi.mocked(globalThis.fetch).mockImplementation(async (input) => {
      const url = String(input);
      if (url.startsWith("/api/drift")) {
        return new Response(
          JSON.stringify({
            pages: PAGES.map((page, index) => ({
              slug: page.slug,
              state: index === 0 ? "broken" : "fresh",
            })),
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ phase: "idle" }), { status: 200 });
    });

    render(<WikiSidebar pages={PAGES} />);

    await waitFor(() =>
      expect(screen.getByText(STATE_LABEL.broken)).toBeInTheDocument(),
    );
    expect(screen.getByText(STATE_LABEL.fresh)).toBeInTheDocument();
    expect(screen.queryByText(STATE_LABEL.stale)).not.toBeInTheDocument();
    expect(screen.queryByText(STATE_LABEL.unknown)).not.toBeInTheDocument();
  });
});

describe("WikiSidebar page type markers", () => {
  it("keeps module markers visually separate from freshness warnings", () => {
    render(<WikiSidebar pages={PAGES} />);

    const moduleLink = screen.getByRole("link", { name: /audit log/i });
    const marker = moduleLink.querySelector('[title="Module page"]');
    expect(marker).toHaveClass("bg-cyan-500");
    expect(marker).not.toHaveClass("bg-pink-500");
    expect(marker).not.toHaveClass("bg-rose-500");
  });
});

/**
 * The maintenance rail is the only always-mounted surface in the app, which
 * makes it where two things have to be reachable: Ask, whose floating button
 * was its sole entry point, and a due Consolidation, which has no
 * daemon to announce itself.
 */
describe("WikiSidebar maintenance views", () => {
  it("offers Ask as a nav link alongside the other views", () => {
    render(<WikiSidebar pages={PAGES} />);

    const ask = screen.getByRole("link", { name: /^Ask$/ });
    expect(ask).toHaveAttribute("href", "/wiki/ask");
    // The chord belongs on the affordance, so it is discoverable from here too.
    expect(ask).toHaveAttribute("title", expect.stringContaining("⇧⌘A"));
  });

  it("marks the active view with aria-current-free accent state on Ask's route", () => {
    pathname.current = "/wiki/ask";
    render(<WikiSidebar pages={PAGES} />);

    expect(screen.getByRole("link", { name: /^Ask$/ })).toHaveClass(
      "border-primary",
    );
  });

  it("badges Consolidate with an accessible name when consolidation is due", async () => {
    vi.mocked(globalThis.fetch).mockImplementation(async (input) => {
      const url = String(input);
      if (url.startsWith("/api/consolidate")) {
        return new Response(JSON.stringify({ status: { due: true } }), {
          status: 200,
        });
      }
      if (url.startsWith("/api/drift")) {
        return new Response(JSON.stringify({ pages: [] }), { status: 200 });
      }
      return new Response(JSON.stringify({ phase: "idle" }), { status: 200 });
    });

    render(<WikiSidebar pages={PAGES} />);

    // The dot is a colour, so its meaning has to be text as well.
    await waitFor(() =>
      expect(screen.getByText("Consolidation due")).toBeInTheDocument(),
    );
    expect(
      screen.getByRole("link", { name: /Consolidate/ }),
    ).toHaveTextContent("Consolidation due");
  });

  it("shows no badge when nothing has accumulated", async () => {
    render(<WikiSidebar pages={PAGES} />);

    // The default stub answers `{}` — no status, so no claim either way.
    await waitFor(() =>
      expect(screen.getByRole("link", { name: /^Ask$/ })).toBeInTheDocument(),
    );
    expect(screen.queryByText("Consolidation due")).not.toBeInTheDocument();
  });
});

describe("WikiSidebar Category rows", () => {
  it("names a Category once, in the row's own text rather than on its icon", () => {
    const withCategory: PageSummary[] = [
      { ...PAGES[0], role: "category" } as PageSummary,
      ...PAGES.slice(1),
    ];
    render(<WikiSidebar pages={withCategory} />);

    // An `aria-label` on the decorative icon made the row announce the icon and
    // the title as two separate things inside one link.
    const link = screen.getByRole("link", { name: /Auth flow, Category/ });
    expect(link.querySelector("svg")).toHaveAttribute("aria-hidden", "true");
    expect(link.querySelector('[aria-label="Category"]')).toBeNull();
  });
});
