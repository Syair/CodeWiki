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
  // Storage outlives a render, so a width or theme one case persists would be
  // read back by the next one. Clearing keeps the store as per-case as the DOM.
  globalThis.localStorage?.clear();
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

/**
 * Node >= 24 defines a global `localStorage` of its own (Web Storage, still
 * experimental) whose getter returns `undefined` unless the process was started
 * with `--localstorage-file`. vitest's jsdom environment copies the jsdom window
 * onto the Node global but, for any key the global *already* owns, only when
 * that key is on vitest's own list of window keys — `localStorage` is on neither
 * side of that condition, so Node's inert placeholder shadows jsdom's perfectly
 * good Storage. (`sessionStorage`, which Node does not define, comes through.)
 *
 * CI pins Node 22, which has no such placeholder, so this only ever bites
 * locally on a newer Node — and it bites hard: every client component that
 * remembers something reads `localStorage` unguarded (the sidebar's persisted
 * width, the theme toggle), so the symptom is a `TypeError` thrown out of an
 * effect in a dozen tests that have nothing to do with storage.
 *
 * The stub is the environment's job, not the components': a browser always has
 * Web Storage, and guarding each call site would be dead code in production
 * written to appease a test host.
 */
if (typeof globalThis.localStorage === "undefined") {
  const entries = new Map<string, string>();
  const storage: Storage = {
    get length() {
      return entries.size;
    },
    key(index: number) {
      return [...entries.keys()][index] ?? null;
    },
    getItem(key: string) {
      return entries.get(String(key)) ?? null;
    },
    setItem(key: string, value: string) {
      entries.set(String(key), String(value));
    },
    removeItem(key: string) {
      entries.delete(String(key));
    },
    clear() {
      entries.clear();
    },
  };
  Object.defineProperty(globalThis, "localStorage", {
    value: storage,
    configurable: true,
    writable: true,
  });
}
