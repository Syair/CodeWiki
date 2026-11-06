import { describe, expect, it } from "vitest";
import { TYPE_ORDER } from "./graph-theme";
import {
  graphStateToQuery,
  parseGraphState,
  searchParamsFrom,
  type GraphViewState,
} from "./graph-url-state";

/** What an empty query parses to: everything off, every type visible. */
const EMPTY_GRAPH_STATE: GraphViewState = {
  focus: null,
  file: null,
  query: "",
  types: null,
  drift: false,
  overlap: false,
  hulls: false,
};

const parse = (query: string): GraphViewState =>
  parseGraphState(new URLSearchParams(query), TYPE_ORDER);
const write = (state: Partial<GraphViewState>): string =>
  graphStateToQuery({ ...EMPTY_GRAPH_STATE, ...state }, TYPE_ORDER);

describe("parseGraphState", () => {
  it("reads an untouched graph as all defaults", () => {
    expect(parse("")).toEqual(EMPTY_GRAPH_STATE);
  });

  it("keeps the existing focus link working", () => {
    // Links to `?focus=<slug>` already exist — the reader's "see this in the
    // graph", the Coverage Map. This param cannot change meaning.
    expect(parse("focus=auth-flow").focus).toBe("auth-flow");
  });

  it("reads filters, search, and every overlay", () => {
    const state = parse("q=auth&types=flow,module&drift=1&overlap=1&hulls=1&file=src/a.ts");

    expect(state).toEqual({
      focus: null,
      file: "src/a.ts",
      query: "auth",
      types: ["flow", "module"],
      drift: true,
      overlap: true,
      hulls: true,
    });
  });

  it("treats a full type list as the default rather than a filter", () => {
    // Otherwise "I turned everything back on" is a different URL from "I never
    // touched the filters", and the two render identically.
    expect(parse(`types=${TYPE_ORDER.join(",")}`).types).toBeNull();
  });

  it("survives a URL that names nothing recognisable", () => {
    // A hand-edited link, or one written before a page type was renamed. An empty
    // filter set would hide the whole graph, which is a worse answer than showing
    // it.
    expect(parse("types=novel,shape").types).toBeNull();
    expect(parse("types=").types).toBeNull();
    expect(parse("types=flow,nonsense").types).toEqual(["flow"]);
  });

  it("reads a flag as off unless it is exactly on", () => {
    expect(parse("drift=0").drift).toBe(false);
    expect(parse("drift=true").drift).toBe(false);
    expect(parse("drift=1").drift).toBe(true);
  });
});

describe("graphStateToQuery", () => {
  it("writes nothing for an untouched graph", () => {
    // So the plain route stays `/wiki/graph`, with no query bolted on.
    expect(write({})).toBe("");
  });

  it("omits defaults and keeps what was changed", () => {
    expect(write({ drift: true })).toBe("drift=1");
    expect(write({ query: "auth" })).toBe("q=auth");
    expect(write({ query: "   " })).toBe("");
  });

  it("writes types in a stable order, not click order", () => {
    // Same view, same URL — otherwise two people who applied the same two filters
    // in different orders cannot tell their links are equivalent.
    expect(write({ types: ["module", "flow"] })).toBe("types=flow,module");
    expect(write({ types: ["flow", "module"] })).toBe("types=flow,module");
  });

  it("round-trips every field", () => {
    const state: GraphViewState = {
      focus: "auth-flow",
      file: "src/lib/auth.ts",
      query: "token",
      types: ["overview", "module"],
      drift: true,
      overlap: true,
      hulls: true,
    };

    expect(parse(write(state))).toEqual(state);
  });

  it("round-trips a focused file with characters that need escaping", () => {
    const state = { ...EMPTY_GRAPH_STATE, file: "src/app/(app)/wiki/[slug]/page.tsx" };

    expect(parse(write(state)).file).toBe(state.file);
  });
});

describe("searchParamsFrom", () => {
  // The route parses the URL on the *server* and hands the result down. Reading
  // `window.location` in the client component instead means the server renders an
  // unfiltered graph and the client a filtered one, and React discards the tree
  // with a hydration error — so this adapter has to agree with a real query
  // string exactly.
  it("parses a Next searchParams record the same way a query string does", () => {
    const record = { focus: "auth-flow", q: "token", types: "flow,module", drift: "1" };

    expect(parseGraphState(searchParamsFrom(record), TYPE_ORDER)).toEqual(
      parse("focus=auth-flow&q=token&types=flow,module&drift=1"),
    );
  });

  it("takes the first value of a repeated param", () => {
    expect(searchParamsFrom({ drift: ["1", "0"] }).get("drift")).toBe("1");
  });

  it("ignores an absent param rather than setting it to 'undefined'", () => {
    expect(searchParamsFrom({ focus: undefined }).has("focus")).toBe(false);
  });
});
