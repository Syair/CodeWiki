import { describe, expect, it } from "vitest";
import { newFeatureId } from "@/lib/wiki/feature-map/id";
import type { ProjectId } from "@/lib/wiki/placement/policy";
import type { ConnectionId } from "@/lib/wiki/workspace/workspace-map-file";
import { scopedHref } from "@/components/wiki/project-link";
import {
  forgetWorkspaceCookie,
  LAST_WORKSPACE_COOKIE,
  legacyWorkspaceRedirect,
  readLastWorkspaceCookie,
  rememberWorkspaceCookie,
  parseWorkspacePath,
  readWorkspaceMapPlace,
  readWorkspaceSearchQuery,
  readWorkspaceAskCitation,
  workspaceAskCitationUrl,
  workspaceIdFromSegment,
  workspaceMapUrl,
  workspaceSearchUrl,
  workspaceSegment,
  workspaceUrl,
  WORKSPACES_URL,
} from "./workspace-url";

const member = newFeatureId() as string as ProjectId;
const PROJECT = newFeatureId() as string as ProjectId;
const read = (url: string) => readWorkspaceMapPlace(new URL(url, "http://x").searchParams);
const redirect = (url: string) => legacyWorkspaceRedirect(new URL(url, "http://x"));

describe("Workspace URLs", () => {
  it("round trips a Feature, External or Connection through Overview and Projects", () => {
    const places = [
      { member, feature: newFeatureId() }, { external: "a & b" }, { connection: newFeatureId() as string as ConnectionId },
    ];
    for (const place of places) {
      const selected = workspaceMapUrl("w1", place);
      const overview = workspaceUrl("w1", "overview", read(selected));
      const projects = workspaceUrl("w1", "projects", read(overview));
      expect(workspaceMapUrl("w1", read(projects))).toBe(selected);
      expect(workspaceUrl("w1", "ask", place)).toBe("/w/w1/ask");
    }
  });

  it("gives each section its own path under the Workspace, the Overview being the Workspace's own", () => {
    expect(workspaceUrl("w1")).toBe("/w/w1");
    expect(workspaceUrl("w1", "map")).toBe("/w/w1/map");
    expect(workspaceUrl("w1", "projects")).toBe("/w/w1/projects");
    expect(workspaceUrl("w1", "settings")).toBe("/w/w1/settings");
  });

  it("encodes an id that is not a plain segment, and reads it back", () => {
    expect(workspaceUrl("team/docs 1")).toBe("/w/team%2Fdocs%201");
    expect(parseWorkspacePath(workspaceUrl("team/docs 1", "map"))).toEqual({
      kind: "workspace",
      workspaceId: "team/docs 1",
      section: "map",
    });
    expect(workspaceIdFromSegment("team%2Fdocs")).toBe("team/docs");
    // Already decoded by the router, or not decodable: taken as it is.
    expect(workspaceIdFromSegment("100%")).toBe("100%");
  });

  it("keeps an id a URL parser would collapse as a dot segment in its own segment", () => {
    expect(workspaceUrl(".")).toBe("/w/~.");
    expect(workspaceUrl("..", "map")).toBe("/w/~../map");
    // Resolved as a browser and the proxy resolve them: still under /w/, still the same id.
    for (const id of [".", ".."]) {
      for (const section of ["overview", "map"] as const) {
        const { pathname } = new URL(workspaceUrl(id, section), "http://x/w/other/settings");
        expect(parseWorkspacePath(pathname)).toEqual({ kind: "workspace", workspaceId: id, section });
      }
    }
  });

  it("reads every segment back to the one id it was built from, escape character included", () => {
    const ids = [".", "..", "...", "~", "~.", "~..", "~~", "~a", "a~", ".a", "%2e", "%2E%2E", "team/docs", "w 1", "100%"];
    const segments = ids.map(workspaceSegment);
    expect(new Set(segments).size).toBe(ids.length);
    for (const [index, id] of ids.entries()) {
      expect(workspaceIdFromSegment(segments[index]!)).toBe(id);
      expect(parseWorkspacePath(workspaceUrl(id, "settings"))).toEqual({ kind: "workspace", workspaceId: id, section: "settings" });
    }
  });

  it("reads which Workspace route a path is, and nothing else as one", () => {
    expect(parseWorkspacePath(WORKSPACES_URL)).toEqual({ kind: "list" });
    expect(parseWorkspacePath("/w/w1")).toEqual({ kind: "workspace", workspaceId: "w1", section: "overview" });
    expect(parseWorkspacePath("/w/w1/settings/")).toEqual({ kind: "workspace", workspaceId: "w1", section: "settings" });
    // Workspace Ask's full page (COD-305).
    expect(parseWorkspacePath("/w/w1/ask")).toEqual({ kind: "workspace", workspaceId: "w1", section: "ask" });
    expect(parseWorkspacePath("/wiki/workspace")).toBeNull();
    expect(parseWorkspacePath(`/p/${PROJECT}/wiki/features`)).toBeNull();
    expect(parseWorkspacePath("/w")).toBeNull();
    expect(parseWorkspacePath("/w/w1/map/extra")).toBeNull();
    // A followed Ask citation is the Workspace's Ask screen: no project's chrome is drawn around it.
    expect(parseWorkspacePath(workspaceAskCitationUrl("w1", { memberId: "m", projectId: PROJECT, url: "/p/x", checkout: "c".repeat(64) }).split("?")[0]!))
      .toEqual({ kind: "workspace", workspaceId: "w1", section: "ask" });
    expect(parseWorkspacePath("/w/w1/search/open")).toBeNull();
  });

  it("is never moved into the tab's project by the link layer", () => {
    for (const url of [WORKSPACES_URL, workspaceUrl("w1"), workspaceMapUrl("w1", { external: "n8n:a" })]) {
      expect(scopedHref(PROJECT, url)).toBe(url);
    }
  });
});

describe("Workspace search URLs", () => {
  it("carry the query in the URL of the Workspace they name, and read it back trimmed", () => {
    expect(workspaceSearchUrl("w1")).toBe("/w/w1/search");
    expect(workspaceSearchUrl("w1", "  ")).toBe("/w/w1/search");
    expect(workspaceSearchUrl("..", " cart & checkout ")).toBe("/w/~../search?q=cart+%26+checkout");
    expect(readWorkspaceSearchQuery(new URL(workspaceSearchUrl("w1", "cart & checkout"), "http://x").searchParams)).toBe(
      "cart & checkout",
    );
    expect(readWorkspaceSearchQuery({ q: ["  first ", "second"] })).toBe("first");
    expect(readWorkspaceSearchQuery({})).toBe("");
    expect(parseWorkspacePath("/w/~../search")).toEqual({ kind: "workspace", workspaceId: "..", section: "search" });
  });
});

describe("Workspace map URLs for a Connection (COD-303)", () => {
  it("round-trip a selected Connection, which selects no Feature beside it, and yield to an External", () => {
    const connection = newFeatureId() as string as ConnectionId;
    const url = workspaceMapUrl("w", { member, feature: newFeatureId(), connection });
    expect(url).toBe(`/w/w/map?c=${connection}`);
    expect(read(url)).toEqual({ member: null, feature: null, connection });
    expect(workspaceMapUrl("w", { connection, external: "n8n:a" })).toBe("/w/w/map?x=n8n%3Aa");
    expect(readWorkspaceMapPlace({ x: "n8n:a", c: connection })).toEqual({ member: null, feature: null, external: "n8n:a" });
    // What is not a minted id selects nothing.
    expect(readWorkspaceMapPlace({ c: "nope" })).toEqual({ member: null, feature: null });
    expect(readWorkspaceMapPlace({ c: connection.toLowerCase() })).toEqual({ member: null, feature: null, connection });
  });
});

describe("Workspace map URLs", () => {
  it("round-trips the map and a selected Feature", () => {
    const feature = newFeatureId();
    expect(workspaceMapUrl("w 1")).toBe("/w/w%201/map");
    expect(read(workspaceMapUrl("w 1"))).toEqual({ member: null, feature: null });
    expect(read(workspaceMapUrl("w", { member, feature }))).toEqual({ member, feature });
  });

  it("round-trips a selected External, which selects no Feature beside it", () => {
    const url = workspaceMapUrl("w", { member, feature: newFeatureId(), external: "n8n:order-sync" });
    expect(url).toBe("/w/w/map?x=n8n%3Aorder-sync");
    expect(read(url)).toEqual({ member: null, feature: null, external: "n8n:order-sync" });
    expect(readWorkspaceMapPlace({ x: "" })).toEqual({ member: null, feature: null });
  });

  it("selects nothing for what is not an id, or a member or a Feature named without the other", () => {
    expect(workspaceMapUrl("w", { member })).toBe("/w/w/map");
    expect(readWorkspaceMapPlace({ m: "nope", f: newFeatureId() })).toEqual({ member: null, feature: null });
    expect(readWorkspaceMapPlace({ m: member })).toEqual({ member: null, feature: null });
    const feature = newFeatureId();
    expect(readWorkspaceMapPlace({ m: member.toLowerCase(), f: feature })).toEqual({ member, feature });
  });
});

describe("legacy Workspace URLs", () => {
  const feature = newFeatureId();

  it.each(["", `/p/${PROJECT}`, "/p/01NOTREGISTEREDANYWHERE0000", "/p/not-even-an-id"])(
    "go to the Workspace they name, under the prefix %j or none, without resolving the project",
    (prefix) => {
      expect(redirect(`${prefix}/wiki/workspace?w=w1`)).toBe("/w/w1");
      expect(redirect(`${prefix}/wiki/workspace/map?w=w1`)).toBe("/w/w1/map");
      expect(redirect(`${prefix}/wiki/workspace/map/?w=w1&m=${member}&f=${feature}`)).toBe(
        `/w/w1/map?m=${member}&f=${feature}`,
      );
      expect(redirect(`${prefix}/wiki/workspace/map?w=w1&x=n8n%3Aorder-sync`)).toBe("/w/w1/map?x=n8n%3Aorder-sync");
    },
  );

  it("keeps an id that needs encoding", () => {
    expect(redirect("/wiki/workspace?w=team%2Fdocs")).toBe("/w/team%2Fdocs");
  });

  it("keep a dot-segment id in the Workspace's own path rather than resolving it away", () => {
    expect(redirect("/wiki/workspace?w=..")).toBe("/w/~..");
    expect(redirect("/wiki/workspace/map?w=..")).toBe("/w/~../map");
    expect(redirect(`/p/${PROJECT}/wiki/workspace?w=.`)).toBe("/w/~.");
  });

  it("go to the Workspace list when they name no Workspace, rather than picking one", () => {
    expect(redirect("/wiki/workspace")).toBe(WORKSPACES_URL);
    expect(redirect(`/p/${PROJECT}/wiki/workspace/map?w=`)).toBe(WORKSPACES_URL);
    expect(redirect(`/wiki/workspace/map?m=${member}&f=${feature}`)).toBe(WORKSPACES_URL);
  });

  it("leave every other URL alone", () => {
    for (const url of ["/wiki/features", `/p/${PROJECT}/wiki/workspaces`, "/wiki/workspace/other", "/w/w1", "/workspace"]) {
      expect(redirect(url)).toBeNull();
    }
  });
});

describe("Workspace Ask citation URLs (COD-305 review)", () => {
  it("round-trip the cited member, Project id and Page address, and name no citation when one is missing", () => {
    const citation = { memberId: "a".repeat(64), projectId: PROJECT, url: `/p/${PROJECT}/wiki/billing--x`, checkout: "b".repeat(64) };
    const url = new URL(workspaceAskCitationUrl("w1", citation), "http://localhost");
    expect(url.pathname).toBe("/w/w1/ask/open");
    expect(readWorkspaceAskCitation(url.searchParams)).toEqual(citation);
    url.searchParams.delete("m");
    expect(readWorkspaceAskCitation(url.searchParams)).toBeNull();
    // A citation without the token of the checkout it was read from names none.
    const tokenless = new URL(workspaceAskCitationUrl("w1", citation), "http://localhost");
    tokenless.searchParams.delete("c");
    expect(readWorkspaceAskCitation(tokenless.searchParams)).toBeNull();
  });
});

describe("The last Workspace cookie", () => {
  const valueOf = (assignment: string) => assignment.split(";")[0].slice(LAST_WORKSPACE_COOKIE.length + 1);

  it("round-trips an id that needs encoding", () => {
    const id = "team a/b; c=d";
    expect(readLastWorkspaceCookie(valueOf(rememberWorkspaceCookie(id)))).toBe(id);
  });

  it("is scoped to the whole app and forgotten by expiring it", () => {
    expect(rememberWorkspaceCookie("w1")).toContain("Path=/");
    expect(forgetWorkspaceCookie()).toContain("Max-Age=0");
    expect(readLastWorkspaceCookie(valueOf(forgetWorkspaceCookie()))).toBeNull();
  });

  it("names no Workspace when absent or malformed", () => {
    expect(readLastWorkspaceCookie(undefined)).toBeNull();
    expect(readLastWorkspaceCookie("%E0%A4%A")).toBeNull();
  });
});
