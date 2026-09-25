import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DriftReport } from "@/lib/drift";
import type { Frontmatter } from "@/lib/wiki/schema";
import { freshnessVerdict } from "@/lib/wiki/freshness-verdict";
import { UNPLACED } from "@/lib/wiki/placement-summary";
import { headingSlug } from "@/lib/wiki/heading-anchor";
import { DEFAULT_FRESHNESS_THRESHOLDS } from "@/lib/wiki/policy";
import { SCROLL_HEADING_EVENT } from "./command-palette";

const router = vi.hoisted(() => ({ push: vi.fn(), refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => router }));
// The freshness dialog's Agent and generation hooks talk to API routes; these
// cases only read what the dialog says about the Freshness anchor. Partial
// mocks, because other reader modules import the hooks' siblings.
vi.mock("./use-agents", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./use-agents")>()),
  useAgents: () => ({
    agents: [],
    agentId: "",
    setAgentId: () => {},
    model: "",
    setModel: () => {},
    effort: "",
    setEffort: () => {},
    loadError: null,
  }),
}));
vi.mock("./use-generation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./use-generation")>()),
  useGeneration: () => ({
    progress: { phase: "idle" },
    running: false,
    snapshot: null,
    run: async () => ({ ok: false, cancelled: true, message: "" }),
    cancel: () => {},
    reset: () => {},
  }),
}));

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
        drift={null}
        freshness={null}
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
          drift={null}
        freshness={null}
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
      expect(scrollIntoView).toHaveBeenCalledWith({ behavior: "smooth", block: "start" });
    } finally {
      Element.prototype.scrollIntoView = originalScroll;
    }
  });
});

/**
 * Every "has the code moved since?" on the reader is asked of the Freshness
 * anchor (ADR-0041, 2026-09-22): a Revalidation moves it while
 * `generated_at_sha` stands still. Asked of the generation stamp, a Page
 * revalidated at HEAD would read as out of date on all three surfaces.
 */
describe("ReaderShell Freshness anchor", () => {
  const revalidated = {
    ...frontmatter,
    generated_at_sha: "aaaa111",
    verified_at_sha: "bbbb222",
  } satisfies Frontmatter;

  function renderShell(
    currentHeadSha: string | null,
    freshness: { drift: DriftReport } | null = null,
  ) {
    const verdict = freshness
      ? freshnessVerdict(
          {
            drift: freshness.drift.state,
            lag: { kind: "known", commits: 3, spanMs: 2 * 86_400_000, anchoredAt: 1 },
            refs: freshness.drift.refs,
            placement: UNPLACED,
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
        drift={freshness?.drift ?? null}
        freshness={verdict}
        related={[]}
        wikiLocationBase=".codewiki"
      >
        <p>Body</p>
      </ReaderShell>,
    );
  }

  /** The Version rail's value for one term. */
  function railValue(term: string): HTMLElement {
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

  it("marks HEAD on the Version rail once it moves past the Revalidation commit", () => {
    renderShell("cccc333");

    expect(railValue("HEAD")).toHaveClass("text-amber-700");
  });

  it("hands the banner both stamps, so its Anchor row names the Revalidation", async () => {
    renderShell("cccc333", {
      drift: {
        state: "stale",
        refs: [{ ref: { kind: "file", path: "src/a.ts" }, status: "stale", reason: "changed" }],
      },
    });

    await userEvent.setup().click(screen.getByRole("button", { name: /Details/ }));
    expect(railValue("Anchor")).toHaveTextContent("verified at bbbb222");
  });

  it("opens the freshness dialog at the Revalidation commit, not the generation", async () => {
    renderShell("bbbb222");

    await userEvent.setup().click(screen.getByRole("button", { name: "Refresh" }));

    expect(railValue("Page verified at")).toHaveTextContent("bbbb222");
    expect(screen.getByText(/The Page is at HEAD/)).toBeInTheDocument();
    expect(screen.queryByText(/Code changed/)).toBeNull();
  });
});
