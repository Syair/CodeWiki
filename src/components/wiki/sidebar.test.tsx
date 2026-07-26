import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { PageSummary } from "@/lib/wiki/read";

// The sidebar reads the active route to highlight a row, and polls two endpoints
// for freshness dots and the "Resume planning" affordance. Neither is what these
// cases are about, so both are stubbed to something inert.
const pathname = vi.hoisted(() => ({ current: "/wiki/auth-flow" }));
vi.mock("next/navigation", () => ({
  usePathname: () => pathname.current,
}));

import { WikiSidebar } from "./sidebar";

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
    parent: null,
  },
];

beforeEach(() => {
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
    expect(panel).toContainElement(screen.getByRole("link", { name: /graph/i }));
  });
});
