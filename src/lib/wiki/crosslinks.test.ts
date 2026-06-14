import { describe, it, expect } from "vitest";
import { buildRoutingMap, type PageInput } from "./routing-map";
import {
  bindCrossLinkIds,
  rewriteCrossLinkId,
  extractCrossLinkIds,
  resolveCrossLink,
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
});

describe("extractCrossLinkIds", () => {
  it("lists distinct bound target ids", () => {
    const body =
      '<CrossLink id="ID_LOGIN" /> <CrossLink id="ID_SESSION" /> <CrossLink id="ID_LOGIN" /> <CrossLink page="unbound" />';
    expect(extractCrossLinkIds(body).sort()).toEqual(["ID_LOGIN", "ID_SESSION"]);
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
});
