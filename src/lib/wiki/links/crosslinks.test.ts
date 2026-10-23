import { describe, it, expect } from "vitest";
import { buildRoutingMap, type PageInput } from "@/lib/wiki/page/routing-map";
import {
  bindCrossLinkIds,
  rewriteCrossLinkId,
  extractCrossLinkIds,
  buildCrossLinkResolverIndex,
  resolveCrossLinkFromIndex,
  _getCrossLinkResolverStats,
  _resetCrossLinkResolverStats,
  resolveCrossLink,
  repointCrossLinkTitle,
  unwrapCrossLink,
  unwrapCrossLinkId,
  unwrapUnresolvedTitleOnlyCrossLinks,
} from "./crosslinks";

const page = (id: string, slug: string, title: string): PageInput => ({
  id,
  slug,
  title,
  type: "flow",
  parent: null,
  provenance: "outline",
  referencePaths: [],
});

const map = buildRoutingMap([
  page("ID_LOGIN", "login-flow", "Login flow"),
  page("ID_SESSION", "session", "Session management"),
]);

describe("bindCrossLinkIds", () => {
  it("stamps the target id onto an unbound cross-link", () => {
    const out = bindCrossLinkIds('See <CrossLink page="Login flow" />.', map);
    expect(out).toBe('See <CrossLink id="ID_LOGIN" page="Login flow" />.');
  });

  it("leaves already-bound and unresolvable links untouched", () => {
    const bound = '<CrossLink id="ID_LOGIN" page="Login flow" />';
    expect(bindCrossLinkIds(bound, map)).toBe(bound);
    const unknown = '<CrossLink page="Nonexistent page" />';
    expect(bindCrossLinkIds(unknown, map)).toBe(unknown);
  });

  it("binds multiple links in one body", () => {
    const out = bindCrossLinkIds(
      '<CrossLink page="Login flow" /> and <CrossLink page="Session management" />',
      map,
    );
    expect(out).toContain('id="ID_LOGIN"');
    expect(out).toContain('id="ID_SESSION"');
  });
});

describe("repointCrossLinkTitle", () => {
  it("rewrites the page label and drops a stale id so it rebinds", () => {
    const out = repointCrossLinkTitle(
      'See <CrossLink id="ID_OLD" page="Login" />.',
      "Login",
      "Login flow",
    );
    expect(out.repointed).toBe(1);
    expect(out.body).toBe('See <CrossLink page="Login flow" />.');
  });

  it("re-points every matching link and leaves others alone", () => {
    const out = repointCrossLinkTitle(
      '<CrossLink page="Login" /> <CrossLink page="Login" /> <CrossLink page="Session management" />',
      "Login",
      "Login flow",
    );
    expect(out.repointed).toBe(2);
    expect(out.body).toBe(
      '<CrossLink page="Login flow" /> <CrossLink page="Login flow" /> <CrossLink page="Session management" />',
    );
  });

  it("preserves the visible children of a non-self-closing link", () => {
    const out = repointCrossLinkTitle(
      '<CrossLink page="Login">the login flow</CrossLink>',
      "Login",
      "Login flow",
    );
    expect(out.body).toBe('<CrossLink page="Login flow">the login flow</CrossLink>');
  });
});

describe("unwrapCrossLink", () => {
  it("drops a self-closing link to its title text", () => {
    const out = unwrapCrossLink('See <CrossLink page="Gone" />.', "Gone");
    expect(out.removed).toBe(1);
    expect(out.body).toBe("See Gone.");
  });

  it("keeps the visible label of a link with children", () => {
    const out = unwrapCrossLink(
      'Read <CrossLink page="Gone">the gone page</CrossLink>!',
      "Gone",
    );
    expect(out.removed).toBe(1);
    expect(out.body).toBe("Read the gone page!");
  });

  it("only touches the named target", () => {
    const out = unwrapCrossLink(
      '<CrossLink page="Gone" /> <CrossLink page="Login flow" />',
      "Gone",
    );
    expect(out.removed).toBe(1);
    expect(out.body).toBe('Gone <CrossLink page="Login flow" />');
  });

  it("does not unwrap example markup inside inline code", () => {
    const body =
      '`<CrossLink page="Gone" />` <CrossLink page="Gone">real label</CrossLink>';
    const out = unwrapCrossLink(body, "Gone");
    expect(out.removed).toBe(1);
    expect(out.body).toBe('`<CrossLink page="Gone" />` real label');
  });
});

describe("rewriteCrossLinkId", () => {
  it("repoints links from the dissolved id to the keep id and counts them", () => {
    const body =
      '<CrossLink id="ID_SESSION" page="Session management" /> x <CrossLink id="ID_SESSION" page="Session management" />';
    const { body: next, rewritten } = rewriteCrossLinkId(body, "ID_SESSION", "ID_LOGIN");
    expect(rewritten).toBe(2);
    expect(next).not.toContain('id="ID_SESSION"');
    expect(next.match(/id="ID_LOGIN"/g)).toHaveLength(2);
  });

  it("leaves links to other ids alone", () => {
    const body = '<CrossLink id="ID_LOGIN" page="Login flow" />';
    expect(rewriteCrossLinkId(body, "ID_SESSION", "ID_X").body).toBe(body);
  });

  it("does not rewrite example markup inside inline code", () => {
    const body =
      '`<CrossLink id="ID_SESSION" page="example" />` ' +
      '<CrossLink id="ID_SESSION" page="real" />';
    const result = rewriteCrossLinkId(body, "ID_SESSION", "ID_LOGIN");
    expect(result.rewritten).toBe(1);
    expect(result.body).toContain('`<CrossLink id="ID_SESSION" page="example" />`');
  });
});

describe("unwrapCrossLinkId", () => {
  it("preserves visible text when a dissolved id has no successor", () => {
    const result = unwrapCrossLinkId(
      'Read <CrossLink id="ID_GONE" page="Gone">the old section</CrossLink>.',
      "ID_GONE",
    );
    expect(result.removed).toBe(1);
    expect(result.body).toBe("Read the old section.");
  });
});

describe("unwrapUnresolvedTitleOnlyCrossLinks", () => {
  it("unwraps only a genuinely missing title-only target", () => {
    const body = [
      '<CrossLink page="Gone">the old page</CrossLink>',
      '<CrossLink page="Login flow" />',
      '<CrossLink id="ID_GONE" page="Gone" />',
      '`<CrossLink page="Gone" />`',
    ].join(" ");
    const result = unwrapUnresolvedTitleOnlyCrossLinks(body, map);
    expect(result.removed).toBe(1);
    expect(result.body).toBe(
      'the old page <CrossLink page="Login flow" /> <CrossLink id="ID_GONE" page="Gone" /> `<CrossLink page="Gone" />`',
    );
  });
});

describe("extractCrossLinkIds", () => {
  it("lists distinct bound target ids", () => {
    const body =
      '<CrossLink id="ID_LOGIN" /> <CrossLink id="ID_SESSION" /> <CrossLink id="ID_LOGIN" /> <CrossLink page="unbound" />';
    expect(extractCrossLinkIds(body).sort()).toEqual(["ID_LOGIN", "ID_SESSION"]);
  });

  it("ignores links inside fenced code blocks (example markup, not edges)", () => {
    const body = [
      "```mdx",
      '<CrossLink id="ID_EXAMPLE" page="Example in docs" />',
      "```",
      '<CrossLink id="ID_LOGIN" page="Login flow" />',
    ].join("\n");
    expect(extractCrossLinkIds(body)).toEqual(["ID_LOGIN"]);
  });

  it("ignores links inside inline code spans (example markup, not edges)", () => {
    const body = [
      'Inline `<CrossLink id="ID_EXAMPLE" page="Example in docs" />` is documentation.',
      '<CrossLink id="ID_LOGIN" page="Login flow" />',
    ].join("\n");
    expect(extractCrossLinkIds(body)).toEqual(["ID_LOGIN"]);
  });
});

describe("resolveCrossLink", () => {
  it("prefers the bound id", () => {
    expect(resolveCrossLink({ id: "ID_LOGIN", page: "stale label" }, map)).toMatchObject({
      slug: "login-flow",
      title: "Login flow",
    });
  });

  it("falls back to title when unbound", () => {
    expect(resolveCrossLink({ page: "Session management" }, map)?.slug).toBe("session");
  });

  it("returns null when nothing resolves (dangling)", () => {
    expect(resolveCrossLink({ id: "ID_GONE", page: "Gone" }, map)).toBeNull();
  });

  it("keeps first-match semantics for duplicate ids and titles", () => {
    const duplicateMap = buildRoutingMap([
      page("DUP_ID", "a-first-id", "First id"),
      page("DUP_ID", "b-second-id", "Second id"),
      page("FIRST_TITLE", "c-first-title", "Duplicate title"),
      page("SECOND_TITLE", "d-second-title", "Duplicate title"),
    ]);
    const index = buildCrossLinkResolverIndex(duplicateMap);

    expect(resolveCrossLinkFromIndex({ id: "DUP_ID" }, index)).toMatchObject({
      id: "DUP_ID",
      slug: "a-first-id",
    });
    expect(resolveCrossLinkFromIndex({ page: "Duplicate title" }, index)).toMatchObject({
      id: "FIRST_TITLE",
      slug: "c-first-title",
    });
  });

  it("builds one linear index and performs constant-time lookups", () => {
    const pages = Array.from({ length: 1_000 }, (_, i) =>
      page(`ID_${i}`, `page-${i}`, `Page ${i}`),
    );
    let iteratorVisits = 0;
    const baseMap = buildRoutingMap(pages);
    const instrumentedPages = new Proxy(baseMap.pages, {
      get(target, property, receiver) {
        if (property === Symbol.iterator) {
          return function* iterator() {
            for (const value of target) {
              iteratorVisits++;
              yield value;
            }
          };
        }
        return Reflect.get(target, property, receiver);
      },
    });
    _resetCrossLinkResolverStats();
    const index = buildCrossLinkResolverIndex({
      ...baseMap,
      pages: instrumentedPages,
    });

    for (let i = 0; i < 15_000; i++) {
      expect(resolveCrossLinkFromIndex({ id: `ID_${i % 1_000}` }, index)?.id).toBe(
        `ID_${i % 1_000}`,
      );
    }

    expect(iteratorVisits).toBe(1_000);
    expect(_getCrossLinkResolverStats()).toEqual({
      indexBuilds: 1,
      indexPageVisits: 1_000,
      idLookups: 15_000,
      titleLookups: 0,
    });
  });
});
