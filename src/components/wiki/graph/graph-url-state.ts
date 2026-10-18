import type { PageType } from "@/lib/wiki/page/schema";

/**
 * The graph view's state, as it travels in the URL (AUD-012).
 *
 * Only `focus` used to be addressable. Everything else — the type filters, the
 * search, the drift overlay, the shared-citation edges, the community hulls, the
 * code neighborhood — lived in `useState`, so the view a person had arrived at
 * after five interactions could not be linked, bookmarked, or reloaded. On a
 * view whose entire purpose is exploring, "look at this" was unanswerable.
 *
 * `focus` keeps its name and its slug encoding because links to it already exist
 * (the reader's "see this in the graph", the Coverage Map).
 */
export type GraphViewState = {
  /** Slug of the selected page node, or null. */
  focus: string | null;
  /** Repo-relative path of the focused file for the code neighborhood (COD-14). */
  file: string | null;
  query: string;
  /** Visible page types. Null means "all", which is also the default. */
  types: PageType[] | null;
  drift: boolean;
  overlap: boolean;
  hulls: boolean;
};

export const EMPTY_GRAPH_STATE: GraphViewState = {
  focus: null,
  file: null,
  query: "",
  types: null,
  drift: false,
  overlap: false,
  hulls: false,
};

function flag(params: URLSearchParams, name: string): boolean {
  return params.get(name) === "1";
}

/**
 * Next's `searchParams` record as a `URLSearchParams`, so the server and the
 * client parse the query the same way.
 *
 * They have to: reading the state from `window.location` on the client while the
 * server rendered from its own `searchParams` is a hydration mismatch — the
 * server draws an unfiltered graph, the client draws the filtered one, and React
 * throws away the tree. The state comes off the server, and this is the adapter.
 *
 * A repeated param (`?drift=1&drift=0`) takes its first value, matching what a
 * single-valued reader would see.
 */
export function searchParamsFrom(
  record: Record<string, string | string[] | undefined>,
): URLSearchParams {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(record)) {
    const first = Array.isArray(value) ? value[0] : value;
    if (first !== undefined) params.set(key, first);
  }
  return params;
}

/**
 * Read the state out of a query string, tolerating anything: a hand-edited URL,
 * a stale link written before a page type existed, a filter list naming every
 * type. Nothing here throws — an unusable value falls back to the default,
 * because the alternative is a shared link that renders an error.
 */
export function parseGraphState(
  params: URLSearchParams,
  allTypes: readonly PageType[],
): GraphViewState {
  const raw = params.get("types");
  let types: PageType[] | null = null;
  if (raw !== null) {
    const named = raw
      .split(",")
      .map((part) => part.trim())
      .filter((part): part is PageType =>
        (allTypes as readonly string[]).includes(part),
      );
    // "All of them" is the default, and an empty or unrecognised list would hide
    // the entire graph — neither deserves to be a distinct URL.
    types = named.length === 0 || named.length === allTypes.length ? null : named;
  }
  return {
    focus: params.get("focus") || null,
    file: params.get("file") || null,
    query: params.get("q") ?? "",
    types,
    drift: flag(params, "drift"),
    overlap: flag(params, "overlap"),
    hulls: flag(params, "hulls"),
  };
}

/**
 * Serialize state back to a query string, omitting every default.
 *
 * Defaults are omitted so the untouched graph stays at a clean `/wiki/graph` and
 * a shared URL only carries what the sender actually changed. Types are written
 * in `allTypes` order rather than click order, so the same view produces the same
 * URL.
 */
export function graphStateToQuery(
  state: GraphViewState,
  allTypes: readonly PageType[],
): string {
  const params = new URLSearchParams();
  if (state.focus) params.set("focus", state.focus);
  if (state.file) params.set("file", state.file);
  if (state.query.trim() !== "") params.set("q", state.query);
  if (state.types !== null && state.types.length !== allTypes.length) {
    params.set(
      "types",
      allTypes.filter((type) => state.types!.includes(type)).join(","),
    );
  }
  if (state.drift) params.set("drift", "1");
  if (state.overlap) params.set("overlap", "1");
  if (state.hulls) params.set("hulls", "1");
  // `toString()` percent-encodes the separator, giving `types=flow%2Cmodule`.
  // A comma is legal unencoded in a query value and parses back identically, and
  // this URL exists to be pasted into a message and occasionally hand-edited —
  // so spend the one line on it being readable.
  return params.toString().replace(/%2C/g, ",");
}
