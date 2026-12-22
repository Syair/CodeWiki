"use client";

import { useEffect, useLayoutEffect, useRef } from "react";
import { useRouter } from "@/components/wiki/project-link";
import { DETAIL_ID, PANEL_ID } from "./feature-dom-id";
import { useMapGo } from "./map-go";

/** One card a card or a tie lights: its Feature id or Feature domain key, the relation's kind, and its tag. */
export type PreviewEntry = { id: string; kind: string; tag: string };

/**
 * The card a reader went up from, focused once the level above has
 * rendered. Module state, so it outlives the navigation that renders it.
 */
let returnFocus: string | null = null;

/** Set by the navigator when it moves on a click, before the move renders. */
export function rememberReturnFocus(id: string | null): void {
  returnFocus = id;
}

// A collapsed overview group stands in for each of its Features, including on a direct link.
const cardsOf = (root: ParentNode, id: string) =>
  root.querySelectorAll<HTMLElement>(
    `[data-feature-id="${id}"], [data-domain-key="${id}"], [data-alone-features~="${id}"], [data-list-feature="${id}"]`,
  );

/**
 * The Feature map's relation preview. Under the pointer or the keyboard
 * focus, a card or a tie with `data-related` lights the cards it names and
 * fades the rest; it writes only `data-preview*` attributes and the empty
 * `[data-preview-tag]` the view renders, so it never touches what React
 * renders, the rendered selection included, and never enters the URL.
 * Escape goes up one level, and focus lands where the level says: the card
 * a reader went up from, or the title of what just opened.
 */
export function RelationPreview({
  level,
  up,
  from,
  arrival,
  opened = false,
}: {
  /** Names the level the URL opens; a new value means a navigation has rendered. */
  level: string;
  /** The URL one level up, which Escape opens; null on the first level. */
  up: string | null;
  /** The card of this level's open item: focused again once Escape has gone up. */
  from: string | null;
  /** What to bring into view, and how, and what to focus on arriving at this level from anywhere but above. */
  arrival: { scrollId: string; focusId: string; block: ScrollLogicalPosition } | null;
  /** Whether a click in the app mounted this level, so where the page is scrolled to is another level's place and not the reader's. */
  opened?: boolean;
}) {
  const router = useRouter();
  // Escape opens the level above in place, as a click on its crumb does.
  const go = useMapGo();
  const clear = useRef<() => void>(() => {});

  useEffect(() => {
    const root = document.querySelector<HTMLElement>("[data-relation-root]");
    if (!root) return;
    let source: HTMLElement | null = null;
    let lit: HTMLElement[] = [];
    let scope: Element | null = null;
    const show = (next: HTMLElement | null) => {
      if (next === source) return;
      for (const card of lit) {
        card.removeAttribute("data-preview");
        card.removeAttribute("data-preview-kind");
        const tag = card.querySelector<HTMLElement>("[data-preview-tag]");
        if (tag) [tag.hidden, tag.textContent] = [true, ""];
      }
      scope?.removeAttribute("data-preview-active");
      [source, lit, scope] = [next, [], null];
      // A selected Feature's relations are rendered by the view and stand.
      if (!next || next.closest("[data-selection]")) return;
      let entries: PreviewEntry[];
      try {
        entries = JSON.parse(next.dataset.related ?? "[]") as PreviewEntry[];
      } catch {
        return;
      }
      next.setAttribute("data-preview", "source");
      lit.push(next);
      for (const { id, kind, tag } of entries) {
        for (const card of cardsOf(root, id)) {
          card.setAttribute("data-preview", "related");
          card.setAttribute("data-preview-kind", kind);
          const words = card.querySelector<HTMLElement>("[data-preview-tag]");
          if (words) [words.textContent, words.hidden] = [tag, false];
          lit.push(card);
        }
      }
      scope = (lit[1] ?? next).closest("[data-preview-scope]");
      scope?.setAttribute("data-preview-active", "");
    };
    const at = (event: Event) =>
      event.target instanceof Element ? event.target.closest<HTMLElement>("[data-related]") : null;
    const onOver = (event: Event) => show(at(event));
    // Heard in the capture phase, so a card's own children leaving would clear it too.
    const onLeave = (event: Event) => {
      if (event.target === root) show(null);
    };
    const onFocusOut = (event: FocusEvent) => {
      if (!(event.relatedTarget instanceof Node) || !root.contains(event.relatedTarget)) show(null);
    };
    // A click leaves the level: what it previewed must not stay on the nodes the next level reuses.
    const onClick = (event: MouseEvent) => {
      // A modified or middle click opens another tab and leaves this one where it is, so no return is due here.
      const here = event.button === 0 && !(event.metaKey || event.ctrlKey || event.shiftKey || event.altKey);
      const back = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-return-focus]") : null;
      if (here && back) returnFocus = back.dataset.returnFocus ?? null;
      show(null);
    };
    const listeners = [
      ["pointerover", onOver],
      ["focusin", onOver],
      ["pointerleave", onLeave],
      ["focusout", onFocusOut],
      ["click", onClick],
    ] as const;
    for (const [type, listener] of listeners) root.addEventListener(type, listener as EventListener, true);
    clear.current = () => show(null);
    return () => {
      for (const [type, listener] of listeners) root.removeEventListener(type, listener as EventListener, true);
      show(null);
    };
  }, []);

  const beforeDetail = useRef<{ panel: HTMLElement; top: number; left: number; pan: number } | null>(null);
  const previousLevel = useRef(opened ? null : level);
  const [scrollId, focusId, block] = [arrival?.scrollId ?? null, arrival?.focusId ?? null, arrival?.block];
  useLayoutEffect(() => {
    clear.current();
    const back = returnFocus;
    // A new route can mount twice in development. Remember the card for
    // both passes, and forget it before the next navigation.
    setTimeout(() => {
      if (returnFocus === back) returnFocus = null;
    }, 0);
    const root = document.querySelector<HTMLElement>("[data-relation-root]");
    const panel = document.getElementById(PANEL_ID);
    const canvas = panel?.querySelector<HTMLElement>("[data-flow-diagram]");
    const card = back ? cardsOf(root ?? document, back)[0] : undefined;
    const target = card ?? (scrollId ? document.getElementById(scrollId) : null);
    const focus = card ?? (focusId ? document.getElementById(focusId) : null);
    // A reader can scroll to a link or press it before hydration. Moving
    // it under the pointer loses the click. A new Feature, even one that
    // reuses the same detail elements, still gets its title and position.
    const sameLevel = previousLevel.current === level;
    previousLevel.current = level;
    const active = document.activeElement;
    const engaged = sameLevel && target?.id === DETAIL_ID && active !== focus && target.contains(active);
    if (!engaged) focus?.focus({ preventScroll: true });

    // Position both the box and the first lines of the detail before the
    // browser takes its snapshot. Scrolling the entire article into view
    // would move an already visible diagram every time the article is long.
    if (root && panel && target?.id === DETAIL_ID) {
      if (beforeDetail.current?.panel !== panel) {
        beforeDetail.current = { panel, top: root.scrollTop, left: canvas?.scrollLeft ?? 0, pan: canvas?.scrollTop ?? 0 };
      }
      const reveal = (keepReadingPosition: boolean) => {
        const bounds = root.getBoundingClientRect();
        const reading = keepReadingPosition && (
          (engaged && active === document.activeElement) || target.getBoundingClientRect().top < bounds.top
        );
        const offset = root.scrollTop;
        // Let the browser account for both scrollbars, including when a
        // sidebar resize moves the detail from beside the diagram to below.
        const selected = from ? cardsOf(panel, from)[0] : undefined;
        selected?.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
        if (reading) {
          // Pan the diagram without losing our place in a long detail.
          root.scrollTop = offset;
          return;
        }
        const top = target.getBoundingClientRect().top;
        const latest = bounds.bottom - Math.min(180, bounds.height);
        if (top < bounds.top) root.scrollTop += top - bounds.top - 12;
        else if (top > latest) root.scrollTop += top - latest;
      };
      if (!engaged) reveal(sameLevel && root.scrollTop > 0);
      if (typeof ResizeObserver !== "undefined") {
        const observer = new ResizeObserver(() => reveal(true));
        observer.observe(root);
        return () => observer.disconnect();
      }
      return;
    }

    const previous = beforeDetail.current;
    beforeDetail.current = null;
    if (previous && root && previous.panel === panel) {
      root.scrollTop = previous.top;
      if (canvas) {
        canvas.scrollLeft = previous.left;
        canvas.scrollTop = previous.pan;
      }
    }
    target?.scrollIntoView({ block: card ? "nearest" : block, inline: "nearest", behavior: "instant" });
  }, [level, scrollId, focusId, block, from]);

  useEffect(() => {
    if (!up) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      const target = event.target;
      if (target instanceof HTMLElement && (target.isContentEditable || target.closest("input, textarea, select"))) return;
      // A dialog on top, the evidence source or the search, takes its own Escape.
      if (document.querySelector("[role=dialog], [role=alertdialog]")) return;
      event.preventDefault();
      returnFocus = from;
      if (!go?.(up)) router.push(up, { scroll: false });
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [router, go, up, from]);

  return null;
}
