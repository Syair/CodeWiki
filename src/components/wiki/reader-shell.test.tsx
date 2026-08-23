import { act, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Frontmatter } from "@/lib/wiki/schema";
import { headingSlug } from "@/lib/wiki/heading-anchor";
import { SCROLL_HEADING_EVENT } from "./command-palette";

const router = vi.hoisted(() => ({ push: vi.fn(), refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => router }));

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
