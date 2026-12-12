import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DriftReport } from "@/lib/drift/check";
import type { Frontmatter } from "@/lib/wiki/page/schema";
import { freshnessVerdict } from "@/lib/wiki/freshness/freshness-verdict";
import { lagUnknown, type PageLag } from "@/lib/wiki/freshness/lag";
import {
  UNPLACED,
  remedyInstruction,
  remedyNotice,
  type PagePlacementSummary,
} from "@/lib/wiki/placement/placement-summary";
import { headingSlug } from "@/lib/wiki/page/heading-anchor";
import { DEFAULT_FRESHNESS_THRESHOLDS } from "@/lib/wiki/placement/policy";
import { SCROLL_HEADING_EVENT } from "./command-palette";

const router = vi.hoisted(() => ({ push: vi.fn(), refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ usePathname: () => "/wiki", useRouter: () => router }));
// The freshness dialog's Agent picker talks to an API route; these cases only
// read what the dialog says about the Freshness anchor. A partial mock,
// because other reader modules import the hook's siblings.
vi.mock("./use-agents", async (importOriginal) => {
  const { stubAgentChoice } = await import("@/test/agent-choice");
  return {
    ...(await importOriginal<typeof import("./use-agents")>()),
    useAgents: () => stubAgentChoice({ agents: [], selection: { agentId: "" } }),
  };
});

import type { PageFreshnessReading } from "@/lib/wiki/freshness/page-freshness";
import { ReaderShell } from "./reader-shell";

function stubDefaultIntersectionObserver(): void {
  class DefaultIntersectionObserver {
    readonly root = null;
    readonly rootMargin = "";
    readonly thresholds: readonly number[] = [];
    constructor(callback: IntersectionObserverCallback) {
      void callback;
    }
    observe(element: Element) {
      void element;
    }
    disconnect() {}
    unobserve() {}
    takeRecords(): IntersectionObserverEntry[] {
      return [];
    }
  }
  vi.stubGlobal("IntersectionObserver", DefaultIntersectionObserver);
}

const frontmatter = {
  title: "Reader test",
  type: "module",
  generated_at_sha: "abc123",
  references: [],
  capabilities: [],
} satisfies Frontmatter;

afterEach(() => {
  vi.unstubAllGlobals();
  router.push.mockReset();
  router.refresh.mockReset();
});

beforeEach(() => {
  // ReaderShell's scroll-spy effect always constructs an observer when a
  // heading is present; every case gets a DOM-safe default before rendering.
  stubDefaultIntersectionObserver();
  // The closed freshness dialog's generation hook looks for a run to adopt;
  // there is none. Anything else the shell fetched would be news.
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (!url.startsWith("/api/generate/run")) throw new Error(`unexpected fetch: ${url}`);
      return Response.json({ run: null });
    }),
  );
});

describe("ReaderShell heading identity", () => {
  it("tracks formatted headings by canonical id rather than rendered text", async () => {
    const tocEntries = [
      "The `code` contract",
      "**Emphasis** and *italics*",
      "Plain heading",
    ];
    let callback: IntersectionObserverCallback | undefined;
    const observed: Element[] = [];
    class FakeIntersectionObserver {
      readonly root = null;
      readonly rootMargin = "";
      readonly thresholds: readonly number[] = [];
      constructor(next: IntersectionObserverCallback) {
        callback = next;
      }
      observe(element: Element) {
        observed.push(element);
      }
      disconnect() {}
      unobserve() {}
      takeRecords(): IntersectionObserverEntry[] {
        return [];
      }
    }
    vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver);

    render(
      <ReaderShell
        slug="reader-test"
        frontmatter={frontmatter}
        tocEntries={tocEntries}
        pages={[]}
        currentHeadSha={null}
        read={null}
        related={[]}
        wikiLocationBase=".codewiki"
      >
        <h2 id={headingSlug(tocEntries[0])}>
          The <code>CODE</code> contract
        </h2>
        <h2 id={headingSlug(tocEntries[1])}>
          <strong>Emphasis</strong> and <em>italics</em>
        </h2>
        <h2 id={headingSlug(tocEntries[2])}>A different rendered label</h2>
      </ReaderShell>,
    );

    await waitFor(() => expect(observed).toHaveLength(tocEntries.length));
    expect(observed.map((heading) => heading.id)).toEqual(
      tocEntries.map(headingSlug),
    );

    const target = document.getElementById(headingSlug(tocEntries[1]));
    if (!target) throw new Error("formatted heading was not rendered");
    await act(async () => {
      callback?.([
        {
          isIntersecting: true,
          target,
          boundingClientRect: { top: 0 } as DOMRectReadOnly,
        } as unknown as IntersectionObserverEntry,
      ], {} as IntersectionObserver);
    });
    await waitFor(() =>
      expect(screen.getByRole("link", { name: tocEntries[1] })).toHaveAttribute(
        "aria-current",
        "location",
      ),
    );
  });

  it("glides only for a short pointer jump with motion enabled", async () => {
    let reduce = false;
    vi.stubGlobal("matchMedia", () => ({ matches: reduce }));
    const heading = "A heading";
    render(
      <ReaderShell
        slug="reader-test"
        frontmatter={frontmatter}
        tocEntries={[heading]}
        pages={[]}
        currentHeadSha={null}
        read={null}
        related={[]}
        wikiLocationBase=".codewiki"
      >
        <h2 id={headingSlug(heading)}>{heading}</h2>
      </ReaderShell>,
    );
    const target = document.getElementById(headingSlug(heading))!;
    const container = target.closest("[data-scroll-container]")!;
    Object.defineProperty(container, "clientHeight", { value: 600 });
    let top = 200;
    target.getBoundingClientRect = () => new DOMRect(0, top, 100, 20);
    const scroll = vi.fn();
    target.scrollIntoView = scroll;
    const link = screen.getByRole("link", { name: heading });
    const user = userEvent.setup();
    await user.click(link);
    expect(scroll).toHaveBeenLastCalledWith({ block: "start", behavior: "smooth" });
    await user.keyboard("{Enter}");
    expect(scroll).toHaveBeenLastCalledWith({ block: "start", behavior: "instant" });
    reduce = true;
    await user.click(link);
    expect(scroll).toHaveBeenLastCalledWith({ block: "start", behavior: "instant" });
    reduce = false;
    top = 2_000;
    await user.click(link);
    expect(scroll).toHaveBeenLastCalledWith({ block: "start", behavior: "instant" });
    expect(scroll).toHaveBeenCalledTimes(4);
  });

  it("deep-links through getElementById even when visible text is formatted", async () => {
    const heading = "The `code` contract";
    const scrollIntoView = vi.fn();
    const originalScroll = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = scrollIntoView;
    try {
      render(
        <ReaderShell
          slug="reader-test"
          frontmatter={frontmatter}
          tocEntries={[heading]}
          pages={[]}
          currentHeadSha={null}
          read={null}
          related={[]}
          wikiLocationBase=".codewiki"
        >
          <h2 id={headingSlug(heading)}>
            The <code>CODE</code> contract
          </h2>
        </ReaderShell>,
      );

      await act(async () => {
        window.dispatchEvent(new CustomEvent(SCROLL_HEADING_EVENT, { detail: heading }));
      });
      expect(scrollIntoView).toHaveBeenCalledWith({ behavior: "instant", block: "start" });
    } finally {
      Element.prototype.scrollIntoView = originalScroll;
    }
  });
});

/**
 * Every "has the code moved since?" on the reader is asked of the Freshness
 * anchor (2026-09-22): a Revalidation moves it while
 * `generated_at_sha` stands still. Asked of the generation stamp, a Page
 * revalidated at HEAD would read as out of date on all three surfaces.
 */
describe("ReaderShell Freshness anchor", () => {
  const revalidated = {
    ...frontmatter,
    generated_at_sha: "aaaa111",
    verified_at_sha: "bbbb222",
  } satisfies Frontmatter;

  const knownLag: PageLag = { kind: "known", commits: 3, spanMs: 2 * 86_400_000, anchoredAt: 1 };
  const staleDrift: DriftReport = {
    state: "stale",
    refs: [{ ref: { kind: "file", path: "src/a.ts" }, status: "stale", reason: "changed" }],
  };

  function renderShell(
    currentHeadSha: string | null,
    freshness: {
      drift: DriftReport;
      lag?: PageLag;
      placement?: PagePlacementSummary;
      basis?: string | null;
      identityError?: string | null;
    } | null = null,
  ) {
    const placement = freshness?.placement ?? UNPLACED;
    const verdict = freshness
      ? freshnessVerdict(
          {
            drift: freshness.drift.state,
            lag: freshness.lag ?? knownLag,
            refs: freshness.drift.refs,
            placement,
          },
          DEFAULT_FRESHNESS_THRESHOLDS,
        )
      : null;
    render(
      <ReaderShell
        slug="reader-test"
        frontmatter={revalidated}
        tocEntries={[]}
        pages={[]}
        currentHeadSha={currentHeadSha}
        read={
          freshness && verdict
            ? ({
                drift: { ...freshness.drift, placement },
                lag: freshness.lag ?? knownLag,
                verdict,
                remedy: verdict.remedy ? remedyNotice(verdict.remedy, placement.trunk) : null,
                basis: freshness.basis ?? null,
                basisFacts: [],
                identityError: freshness.identityError ?? null,
              } as PageFreshnessReading)
            : null
        }
        related={[]}
        wikiLocationBase=".codewiki"
      >
        <p>Body</p>
      </ReaderShell>,
    );
    return verdict;
  }

  /** A value on the Version rail, never the banner's Details grid beside it. */
  function railValue(term: string): HTMLElement {
    const rail = screen.getByRole("complementary");
    const dd = within(rail).getByText(term, { selector: "dt" }).nextElementSibling;
    if (!(dd instanceof HTMLElement)) throw new Error(`no value for ${term}`);
    return dd;
  }

  /** A value in the dialog or the banner, whichever holds the term. */
  function termValue(term: string): HTMLElement {
    const dd = screen.getByText(term, { selector: "dt" }).nextElementSibling;
    if (!(dd instanceof HTMLElement)) throw new Error(`no value for ${term}`);
    return dd;
  }

  it("keeps HEAD quiet on the Version rail when it is the Revalidation commit", () => {
    renderShell("bbbb222");

    expect(railValue("Generated")).toHaveTextContent("aaaa111");
    expect(railValue("Verified")).toHaveTextContent("bbbb222");
    expect(railValue("HEAD")).toHaveTextContent("bbbb222");
    expect(railValue("HEAD")).not.toHaveClass("text-amber-700");
  });

  it("keeps a 12-character HEAD quiet against the 7-character anchor of the same commit", () => {
    // HEAD arrives at the basis label's length; the stamp was stored short.
    renderShell("bbbb2220a1b2");

    expect(railValue("HEAD")).toHaveTextContent("bbbb2220a1b2");
    expect(railValue("HEAD")).not.toHaveClass("text-amber-700");
  });

  it("marks HEAD on the Version rail once it moves past the Revalidation commit", () => {
    renderShell("cccc333");

    expect(railValue("HEAD")).toHaveClass("text-amber-700");
  });

  it("hands the banner both stamps, so its Anchor row names the Revalidation", async () => {
    renderShell("cccc333", { drift: staleDrift });

    await userEvent.setup().click(screen.getByRole("button", { name: /Details/ }));
    expect(termValue("Anchor")).toHaveTextContent("verified at bbbb222");
  });

  it("opens the freshness dialog at the Revalidation commit, not the generation", async () => {
    renderShell("bbbb222");

    await userEvent.setup().click(screen.getByRole("button", { name: "Refresh" }));

    expect(termValue("Page verified at")).toHaveTextContent("bbbb222");
    expect(screen.getByText(/The Page is at HEAD/)).toBeInTheDocument();
    expect(screen.queryByText(/Code changed/)).toBeNull();
  });

  it("opens the freshness dialog on arrival from a link that asks for it, and drops the ask from the address", async () => {
    window.history.replaceState(null, "", "/wiki/sign-in?feature=abc&freshness=open");
    renderShell("bbbb222");

    expect(await screen.findByRole("dialog")).toBeInTheDocument();
    expect(termValue("Page verified at")).toHaveTextContent("bbbb222");
    expect(window.location.search).toBe("?feature=abc");
    window.history.replaceState(null, "", "/");
  });

  it("leaves the Lag figure and its basis to the banner, and the Version rail as it was", async () => {
    renderShell("cccc333", { drift: staleDrift, basis: "origin/main@786f4bb00000" });

    const rail = screen.getByRole("complementary");
    expect(within(rail).queryByText("Lag", { selector: "dt" })).toBeNull();
    expect(within(rail).queryByText("Lag counted at", { selector: "dt" })).toBeNull();
    await userEvent.setup().click(screen.getByRole("button", { name: /Details/ }));
    expect(termValue("Lag")).toHaveTextContent("3 commits over 2 days, counted at origin/main@786f4bb00000");
  });

  it("says why Lag is unknown on the rail when a Fresh Page shows no banner", () => {
    // Tone "none": the verdict's reason names the cause, but no banner shows it.
    const lag = lagUnknown("git-too-old", { floor: "2.31.0", version: "2.30.1" });
    const verdict = renderShell("bbbb222", {
      drift: {
        state: "fresh",
        refs: [{ ref: { kind: "file", path: "src/a.ts" }, status: "fresh", reason: "unchanged" }],
      },
      lag,
    });

    expect(verdict?.tone).toBe("none");
    expect(screen.queryByRole("button", { name: /Details/ })).toBeNull();
    expect(within(screen.getByRole("complementary")).getByText(lag.reason)).toBeVisible();
  });

  it("leaves the Lag reason to the banner when the banner shows", () => {
    const lag = lagUnknown("no-trunk", { configError: null });
    renderShell("cccc333", { drift: staleDrift, lag });

    expect(screen.getByRole("button", { name: /Details/ })).toBeVisible();
    expect(within(screen.getByRole("complementary")).queryByText(lag.reason)).toBeNull();
  });

  it("opens the remedy view from the rail's Refresh under pull, with nothing to stamp", async () => {
    const pull: PagePlacementSummary = { trunk: "main", newer: ["bbbb222"], shallow: [], missing: [], incomplete: false, codeRootUnverifiable: false, wrongRepository: false };
    renderShell("aaaa1110a1b2", { drift: staleDrift, placement: pull });

    // The banner offers nothing to stamp with either.
    expect(screen.queryByRole("button", { name: "Regenerate…" })).toBeNull();
    expect(screen.getAllByRole("button", { name: "Refresh" })).toHaveLength(1);

    await userEvent.setup().click(screen.getByRole("button", { name: "Refresh" }));

    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText(/^HEAD is older than this Page's evidence/)).toBeVisible();
    expect(within(dialog).getByText(new RegExp(remedyInstruction("pull", "main")))).toBeVisible();
    expect(within(dialog).queryByRole("button", { name: "Content is still accurate" })).toBeNull();
    expect(within(dialog).queryByRole("button", { name: "Refresh affected content" })).toBeNull();
    expect(within(dialog).queryByRole("button", { name: /Rebuild/ })).toBeNull();
  });

  it("hands the dialog the verdict's human-only actions under fetch then confirm", async () => {
    // Evidence a wiki repository's code clone lacks: no Agent may
    // stamp past it, but the person reading may, after a fetch and a
    // confirmation, so the dialog they open offers those actions live.
    const missing: PagePlacementSummary = { trunk: "main", newer: [], shallow: [], missing: ["f00dfeed0000"], incomplete: false, codeRootUnverifiable: false, wrongRepository: false };
    const verdict = renderShell("aaaa1110a1b2", { drift: staleDrift, placement: missing });
    expect(verdict?.humanOnly).toEqual(["refresh", "regenerate", "revalidate"]);

    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Confirm missing evidence…" }));

    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText(/^This clone of the code repository lacks some of this Page's evidence/)).toBeVisible();
    expect(within(dialog).getByRole("button", { name: "Content is still accurate" })).toBeEnabled();
    // Refresh and rebuild need an Agent, and this shell's Agent list is empty.
    expect(within(dialog).getByRole("button", { name: "Refresh affected content" })).toBeDisabled();
    expect(within(dialog).getByRole("button", { name: "Rebuild…" })).toBeDisabled();
  });

  it("shows the clone's configuration error in the dialog in place of freshness advice", async () => {
    const identityError =
      "CODEWIKI_TARGET (/elsewhere) is not the code repository this wiki documents: " +
      ".codewiki/policy.json records code.root 1111111111111111111111111111111111111111.";
    const wrong: PagePlacementSummary = { ...UNPLACED, trunk: "main", wrongRepository: true };
    renderShell("cccc333", { drift: staleDrift, placement: wrong, identityError });

    await userEvent.setup().click(
      within(screen.getByRole("complementary")).getByRole("button", { name: "Refresh" }),
    );

    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText(identityError)).toBeVisible();
    expect(within(dialog).queryByText(/Code changed after this Page/)).toBeNull();
    expect(within(dialog).queryByText("Choose the cheapest truthful freshness action.")).toBeNull();
    for (const name of ["Content is still accurate", "Refresh affected content", /Rebuild/]) {
      expect(within(dialog).queryByRole("button", { name })).toBeNull();
    }
  });
});
