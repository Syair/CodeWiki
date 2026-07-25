import { afterEach } from "vitest";
import { cleanup } from "@testing-library/react";
// Registers the DOM matchers (toHaveFocus, toHaveAttribute, toBeVisible …) on
// vitest's `expect`. Worth the import for the failure messages alone: "expected
// element to have focus, but focus was on <button aria-label=…>" beats a bare
// `false !== true`.
import "@testing-library/jest-dom/vitest";

/**
 * Shared setup for the `dom` vitest project (every `*.test.tsx`).
 *
 * Unmounting between cases is not optional here: React Testing Library renders
 * into a container it appends to `document.body`, and jsdom keeps that body for
 * the whole file. Without this, `getByRole` in the second case would see the
 * first case's tree too, and a query that should be unambiguous starts failing
 * with "found multiple elements" — or worse, passes against the stale one.
 */
afterEach(() => {
  cleanup();
});

/**
 * jsdom has no layout engine, so it ships no `scrollIntoView` at all — calling
 * it throws rather than no-ops. Several components scroll something into view on
 * mount (the sidebar reveals the active page row after a navigation), and
 * without this every test of those components dies in an effect for a reason
 * that has nothing to do with what it is testing.
 *
 * A no-op is the honest stub: there is nothing to scroll in a layout-less DOM,
 * and a test that cared whether scrolling happened would spy on this itself.
 */
if (typeof Element.prototype.scrollIntoView !== "function") {
  Element.prototype.scrollIntoView = function scrollIntoView() {};
}
