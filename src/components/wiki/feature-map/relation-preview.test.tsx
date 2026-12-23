import { cleanup, fireEvent, render } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { StrictMode } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Link } from "@/components/wiki/project-link";
import { DETAIL_ID, DETAIL_TITLE_ID, PANEL_ID } from "./feature-dom-id";
import { RelationPreview, type PreviewEntry } from "./relation-preview";

const router = vi.hoisted(() => ({ push: vi.fn() }));

vi.mock("next/navigation", () => ({ usePathname: () => "/wiki/features", useRouter: () => router }));

const related = (entries: PreviewEntry[]) => JSON.stringify(entries);

/** Three Feature cards and a tie, as the server renders them: B relates to A, the tie lights A and C. */
function Cards({ selection = false }: { selection?: boolean }) {
  return (
    <div data-relation-root data-selection={selection ? "" : undefined}>
      <ol data-preview-scope>
        <li>
          <a href="/a" data-feature-id="A" data-related={related([{ id: "B", kind: "page", tag: "Same Page" }])}>
            A<span data-preview-tag hidden />
          </a>
        </li>
        <li>
          <a href="/b" data-feature-id="B">
            B<span data-preview-tag hidden />
          </a>
        </li>
        <li>
          <a href="/c" data-feature-id="C">
            C<span data-preview-tag hidden />
          </a>
        </li>
      </ol>
      <div
        data-tie
        data-related={related([
          { id: "A", kind: "state-chart", tag: "Links this State chart" },
          { id: "C", kind: "state-chart", tag: "Links this State chart" },
        ])}
      >
        <a href="/tie">A tie</a>
      </div>
      <a href="/up" data-return-focus="B">
        Close
      </a>
    </div>
  );
}

const card = (id: string) => document.querySelector<HTMLElement>(`[data-feature-id='${id}']`)!;
const tagOf = (id: string) => card(id).querySelector<HTMLElement>("[data-preview-tag]")!;
const scope = () => document.querySelector("[data-preview-scope]")!;

beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
});
afterEach(() => {
  cleanup();
  router.push.mockReset();
});

describe("RelationPreview", () => {
  it.each(["scrolled", "focused"])("keeps a %s link in place during hydration until a different Feature opens", (state) => {
    const { container } = render(
      <div data-relation-root>
        <div id={PANEL_ID}>
          <a href="/a" data-feature-id="A">A</a>
          <article id={DETAIL_ID}>
            <h3 tabIndex={-1} id={DETAIL_TITLE_ID}>Title</h3>
            <Link href="/wiki/plan">Plan</Link>
          </article>
        </div>
      </div>,
    );
    const root = container.querySelector<HTMLElement>("[data-relation-root]")!;
    const detail = container.querySelector("article")!;
    const link = detail.querySelector("a")!;
    root.getBoundingClientRect = () => new DOMRect(0, 50, 1000, 670);
    detail.getBoundingClientRect = () => new DOMRect(0, 222 - root.scrollTop, 300, 900);
    root.scrollTop = 334;
    if (state === "focused") link.focus();
    const arrival = { scrollId: DETAIL_ID, focusId: DETAIL_TITLE_ID, block: "nearest" } as const;
    const preview = (id: string) => (
      <StrictMode>
        <RelationPreview level={`feature ${id}`} from={id} up="/wiki/features" arrival={arrival} />
      </StrictMode>
    );
    const { rerender } = render(preview("A"));
    expect(root.scrollTop).toBe(334);
    if (state === "focused") expect(document.activeElement).toBe(link);

    rerender(preview("B"));
    expect(document.activeElement).toBe(detail.querySelector("h3"));
    expect(root.scrollTop).toBeLessThan(334);
  });

  it("shows a Feature opened from the scrolled list from its first line", () => {
    const { container } = render(
      <div data-relation-root>
        <div id={PANEL_ID}>
          <article id={DETAIL_ID}>
            <h3 tabIndex={-1} id={DETAIL_TITLE_ID}>Title</h3>
          </article>
        </div>
      </div>,
    );
    const root = container.querySelector<HTMLElement>("[data-relation-root]")!;
    root.getBoundingClientRect = () => new DOMRect(0, 50, 1000, 670);
    container.querySelector("article")!.getBoundingClientRect = () => new DOMRect(0, 222 - root.scrollTop, 300, 900);
    root.scrollTop = 990;
    render(
      <StrictMode>
        <RelationPreview
          opened
          level="feature A"
          from="A"
          up="/wiki/features?view=list"
          arrival={{ scrollId: DETAIL_ID, focusId: DETAIL_TITLE_ID, block: "nearest" }}
        />
      </StrictMode>,
    );
    // The detail sits just under the top edge of what scrolls.
    expect(222 - root.scrollTop).toBe(62);
  });

  it("lights the cards a card under the pointer relates to, on the same nodes, and clears them when it leaves", () => {
    render(
      <>
        <Cards />
        <RelationPreview level="domain" up="/wiki/features" from="D" arrival={null} />
      </>,
    );
    const nodes = ["A", "B", "C"].map(card);

    fireEvent.pointerOver(card("A"));
    expect(card("A").getAttribute("data-preview")).toBe("source");
    expect(card("B").getAttribute("data-preview")).toBe("related");
    expect(card("B").getAttribute("data-preview-kind")).toBe("page");
    expect(tagOf("B").hidden).toBe(false);
    expect(tagOf("B").textContent).toBe("Same Page");
    expect(card("C").hasAttribute("data-preview")).toBe(false);
    expect(scope().hasAttribute("data-preview-active")).toBe(true);
    // Attributes only: no card was replaced.
    expect(["A", "B", "C"].map(card)).toEqual(nodes);

    fireEvent.pointerLeave(document.querySelector("[data-relation-root]")!);
    expect(card("B").hasAttribute("data-preview")).toBe(false);
    expect(tagOf("B").hidden).toBe(true);
    expect(tagOf("B").textContent).toBe("");
    expect(scope().hasAttribute("data-preview-active")).toBe(false);
  });

  it("previews the same under the keyboard focus, and a tie lights exactly the Features that share it", () => {
    render(
      <>
        <Cards />
        <RelationPreview level="domain" up="/wiki/features" from="D" arrival={null} />
      </>,
    );

    card("A").focus();
    expect(card("B").getAttribute("data-preview")).toBe("related");

    document.querySelector<HTMLElement>("[data-tie] a")!.focus();
    expect(card("B").hasAttribute("data-preview")).toBe(false);
    expect(["A", "C"].map((id) => card(id).getAttribute("data-preview-kind"))).toEqual(["state-chart", "state-chart"]);
    expect(tagOf("C").textContent).toBe("Links this State chart");
    // The tie's own Feature links are no cards: they light nothing of their own.
    expect(card("B").hasAttribute("data-preview-kind")).toBe(false);
  });

  it("leaves a server-rendered selection alone", () => {
    render(
      <>
        <Cards selection />
        <RelationPreview level="feature" up="/wiki/features?domain=D" from="A" arrival={null} />
      </>,
    );
    fireEvent.pointerOver(card("A"));
    expect(document.querySelector("[data-preview]")).toBeNull();
  });

  it("goes up one level on Escape, and focuses the card it went up from once the level above renders", async () => {
    const { rerender } = render(
      <>
        <Cards />
        <RelationPreview level="feature" up="/wiki/features?domain=D" from="B" arrival={null} />
      </>,
    );

    await userEvent.keyboard("{Escape}");
    expect(router.push).toHaveBeenCalledWith("/wiki/features?domain=D", { scroll: false });

    rerender(
      <>
        <Cards />
        <RelationPreview level="domain" up="/wiki/features" from="D" arrival={{ scrollId: "x", focusId: "x", block: "start" }} />
      </>,
    );
    expect(document.activeElement).toBe(card("B"));
  });

  it("does not go up from the first level, from a field, or under a dialog", async () => {
    const { rerender } = render(
      <>
        <Cards />
        <RelationPreview level="map" up={null} from={null} arrival={null} />
      </>,
    );
    await userEvent.keyboard("{Escape}");

    rerender(
      <>
        <Cards />
        <input aria-label="field" />
        <RelationPreview level="domain" up="/wiki/features" from="D" arrival={null} />
      </>,
    );
    document.querySelector("input")!.focus();
    await userEvent.keyboard("{Escape}");

    rerender(
      <>
        <Cards />
        <div role="dialog">A dialog</div>
        <RelationPreview level="domain" up="/wiki/features" from="D" arrival={null} />
      </>,
    );
    await userEvent.keyboard("{Escape}");
    expect(router.push).not.toHaveBeenCalled();
  });

  it("remembers the card a Close link returns to", () => {
    const { rerender } = render(
      <>
        <Cards />
        <RelationPreview level="feature" up="/wiki/features?domain=D" from="A" arrival={null} />
      </>,
    );
    fireEvent.click(document.querySelector("[data-return-focus]")!);
    rerender(
      <>
        <Cards />
        <RelationPreview level="domain" up="/wiki/features" from="D" arrival={null} />
      </>,
    );
    expect(document.activeElement).toBe(card("B"));
  });

  it("forgets a Close link opened in another tab, so the next level focuses its own title", async () => {
    // The card an earlier test returned to is forgotten a task after it rendered.
    await new Promise((resolve) => setTimeout(resolve, 0));
    const { rerender } = render(
      <>
        <Cards />
        <RelationPreview level="feature" up="/wiki/features?domain=D" from="A" arrival={null} />
      </>,
    );
    const close = document.querySelector("[data-return-focus]")!;
    fireEvent.click(close, { ctrlKey: true });
    fireEvent.click(close, { button: 1 });
    rerender(
      <>
        <Cards />
        <h2 id="title" tabIndex={-1}>
          Title
        </h2>
        <RelationPreview
          level="other-feature"
          up="/wiki/features?domain=D"
          from="C"
          arrival={{ scrollId: "title", focusId: "title", block: "start" }}
        />
      </>,
    );
    expect(document.activeElement?.id).toBe("title");
  });
});
