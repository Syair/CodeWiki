/**
 * Every address a **Workspace** has, and the one place they are built and
 * read (COD-301). A Workspace is not a project and is never served inside
 * one: its URLs are absolute app paths (`/workspaces`, `/w/<id>/…`) that the
 * reader's link layer passes through untouched, so a link to a Workspace
 * opens the same Workspace from any tab, whichever project is current and
 * whichever project the tab shows.
 *
 * The Feature map's place is the Workspace's Feature map, and the Feature it
 * selects, named by its member and its Feature id, or the **External** it
 * selects, named by its key. A member is named by its **Project id**, the one
 * name a Feature of another project has (a hand-over stores it), so a link
 * here keeps working when the member's checkout moves.
 *
 * Before COD-301 a Workspace lived under a project's reader, at
 * `/wiki/workspace?w=<id>` and `/wiki/workspace/map?w=<id>&m=&f=&x=`, with or
 * without a `/p/<projectId>` prefix. {@link legacyWorkspaceRedirect} maps
 * those to their canonical URL without reading the registry, so a link keeps
 * working after the project it was written under is removed.
 *
 * Free of Node imports: client components and the proxy build these.
 */

import { hasMintedIdFormat } from "@/lib/wiki/page/id-format";
import { withSearchParams, type PageSearchParams } from "@/lib/wiki/page/page-url";
import type { FeatureId } from "@/lib/wiki/feature-map/id";
import type { ConnectionId } from "@/lib/wiki/workspace/workspace-map-file";
import type { ProjectId } from "@/lib/wiki/placement/policy";

/** Every Workspace on this machine, and where a new one is made. */
export const WORKSPACES_URL = "/workspaces";

const WORKSPACE_SEGMENT = "w";

/**
 * The cookie naming the Workspace this browser last opened, so `/` can open
 * that Workspace's Feature map rather than one project. Presentation only:
 * it is held by the browser, never by the registry, so two windows or two
 * people on one machine keep their own, and `/` checks the Workspace still
 * exists before following it. Choosing a project in the project switcher
 * clears it, since that choice says the reader wants a project again.
 */
export const LAST_WORKSPACE_COOKIE = "codewiki-last-workspace";

/** The `document.cookie` assignment that remembers `workspace` for a year. */
export function rememberWorkspaceCookie(workspace: string): string {
  return `${LAST_WORKSPACE_COOKIE}=${encodeURIComponent(workspace)}; Path=/; Max-Age=31536000; SameSite=Lax`;
}

/** The `document.cookie` assignment that forgets the last Workspace. */
export function forgetWorkspaceCookie(): string {
  return `${LAST_WORKSPACE_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax`;
}

/** The Workspace id a {@link LAST_WORKSPACE_COOKIE} value names, or null when it names none. */
export function readLastWorkspaceCookie(value: string | undefined): string | null {
  if (!value) return null;
  try {
    const id = decodeURIComponent(value);
    return id === "" ? null : id;
  } catch {
    return null;
  }
}

/**
 * The screens of one Workspace, in the order its navigation lists them. The
 * Overview is the Workspace's own URL. `ask` is Workspace Ask's full page (COD-305),
 * `impact` the Workspace impact view (COD-309).
 */
export const WORKSPACE_SECTIONS = ["overview", "map", "search", "ask", "impact", "projects", "settings"] as const;
export type WorkspaceSection = (typeof WORKSPACE_SECTIONS)[number];

/** The path segment under `/w/<id>` of each section; the Overview has none. */
export const SECTION_SEGMENTS: Record<WorkspaceSection, string | null> = {
  overview: null,
  map: "map",
  search: "search",
  ask: "ask",
  impact: "impact",
  projects: "projects",
  settings: "settings",
};

/** The query parameter of the Search screen. */
const SEARCH_PARAM = "q";

/**
 * `workspace`'s Search screen, answering `query` when one is given. The query
 * is in the URL, so the results on screen are always the Workspace's the URL
 * names: a search started in one Workspace never lands in another's screen.
 */
export function workspaceSearchUrl(workspace: string, query = ""): string {
  const asked = query.trim();
  return withSearchParams(workspaceUrl(workspace, "search"), { [SEARCH_PARAM]: asked === "" ? undefined : asked });
}

/** The query a Search screen's URL asks, trimmed; empty for none. */
export function readWorkspaceSearchQuery(params: PageSearchParams | URLSearchParams): string {
  return (param(params, SEARCH_PARAM) ?? "").trim();
}

/**
 * A Page a Workspace Ask answer cites: the member that supplied it, the
 * Project id it was read under, its address, and the opaque token of the very
 * checkout it was read from (`checkout-token.ts`), so a checkout that later
 * takes the member's place, at its path or as its wiki, is not taken for it.
 */
export type WorkspaceAskCitation = { memberId: string; projectId: string; url: string; checkout: string };

const CITATION_PARAMS = { memberId: "m", projectId: "p", url: "to", checkout: "c" } as const;

/**
 * Where a Workspace Ask citation is followed (COD-305): a step that opens
 * `citation.url` only while its Project id still opens the checkout of the
 * member that supplied the Page. Two checkouts can hold one id, and its
 * binding can move after the answer, so the address alone could open the other.
 */
export function workspaceAskCitationUrl(
  workspace: string,
  citation: WorkspaceAskCitation,
  /** The screen the link was drawn on, where a refusal is explained: Ask's citations, or the impact view's targets. */
  section: Extract<WorkspaceSection, "ask" | "impact" | "search"> = "ask",
  query?: string,
): string {
  return withSearchParams(`${workspaceUrl(workspace, section)}/open`, {
    [CITATION_PARAMS.memberId]: citation.memberId,
    [CITATION_PARAMS.projectId]: citation.projectId,
    [CITATION_PARAMS.url]: citation.url,
    [CITATION_PARAMS.checkout]: citation.checkout,
    ...(section === "search" ? { [SEARCH_PARAM]: query } : {}),
  });
}

/** The citation a resolver URL names, or null when it names none in full. */
export function readWorkspaceAskCitation(params: PageSearchParams | URLSearchParams): WorkspaceAskCitation | null {
  const memberId = param(params, CITATION_PARAMS.memberId);
  const projectId = param(params, CITATION_PARAMS.projectId);
  const url = param(params, CITATION_PARAMS.url);
  const checkout = param(params, CITATION_PARAMS.checkout);
  return memberId && projectId && url && checkout ? { memberId, projectId, url, checkout } : null;
}

/**
 * Marks a segment whose id was escaped. A URL parser collapses a `.` or `..`
 * segment, percent-encoded or not, so such an id would lose its own path:
 * `/w/..` is `/`. One `~` before the encoded id keeps it a segment, and an id
 * that itself starts with `~` gets one too, so every segment reads back to
 * exactly one id. `~` is unreserved: no encoder or router rewrites it.
 */
const ESCAPE = "~";
const DOT_SEGMENT = /^\.{1,2}$/;

/** The `/w/<segment>` path segment of a Workspace id. */
export function workspaceSegment(workspace: string): string {
  const encoded = encodeURIComponent(workspace);
  return DOT_SEGMENT.test(workspace) || workspace.startsWith(ESCAPE) ? `${ESCAPE}${encoded}` : encoded;
}

/** `workspace`'s `section`, its Overview by default. */
export function workspaceUrl(
  workspace: string, section: WorkspaceSection = "overview", place?: Partial<WorkspaceMapPlace>,
): string {
  const base = `/${WORKSPACE_SEGMENT}/${workspaceSegment(workspace)}`;
  const segment = SECTION_SEGMENTS[section];
  const path = segment === null ? base : `${base}/${segment}`;
  return place && carriesMapSelection(segment) ? withMapPlace(path, place) : path;
}

export function carriesMapSelection(segment: string | null): boolean {
  return segment === SECTION_SEGMENTS.overview || segment === SECTION_SEGMENTS.map || segment === SECTION_SEGMENTS.projects;
}

/**
 * The Workspace id a `/w/<segment>` path segment names, the inverse of
 * {@link workspaceSegment}. The router hands the segment over still
 * percent-encoded; an id is opaque, so a segment that does not decode is
 * taken as it is rather than refused.
 */
export function workspaceIdFromSegment(segment: string): string {
  let decoded: string;
  try {
    decoded = decodeURIComponent(segment);
  } catch {
    decoded = segment;
  }
  return decoded.startsWith(ESCAPE) ? decoded.slice(ESCAPE.length) : decoded;
}

/** Where a path stands among the Workspace routes, or null for a path that is none of them. */
export type WorkspacePath = { kind: "list" } | { kind: "workspace"; workspaceId: string; section: WorkspaceSection | null };

/**
 * Read a pathname as a Workspace route. A path under `/w/<id>` that names no
 * section (a reserved or mistyped one) is still that Workspace's, with a null
 * section: the shell around it is the Workspace's either way.
 */
export function parseWorkspacePath(pathname: string): WorkspacePath | null {
  if (pathname === WORKSPACES_URL || pathname === `${WORKSPACES_URL}/`) return { kind: "list" };
  // A followed Ask citation that is not opened is explained on Ask's own screen.
  const citation = new RegExp(`^/${WORKSPACE_SEGMENT}/([^/]+)/(${SECTION_SEGMENTS.ask}|${SECTION_SEGMENTS.impact})/open/?$`).exec(pathname);
  if (citation) {
    const section = citation[2] === SECTION_SEGMENTS.ask ? "ask" : "impact";
    return { kind: "workspace", workspaceId: workspaceIdFromSegment(citation[1]!), section };
  }
  const match = new RegExp(`^/${WORKSPACE_SEGMENT}/([^/]+)(?:/([^/]*))?/?$`).exec(pathname);
  if (!match) return null;
  const workspaceId = workspaceIdFromSegment(match[1]!);
  const rest = match[2] ?? "";
  const section =
    rest === "" ? "overview" : (WORKSPACE_SECTIONS.find((name) => SECTION_SEGMENTS[name] === rest) ?? null);
  return { kind: "workspace", workspaceId, section };
}

/**
 * The Feature the reader selected, by its member's Project id and its id,
 * both null for none; or the External, by its key. One place selects one
 * thing: an External selected selects no Feature.
 */
export type WorkspaceMapPlace = {
  member: ProjectId | null;
  feature: FeatureId | null;
  external?: string | null;
  /** A Connection selected by its id (COD-303); it selects no Feature or External beside it. */
  connection?: ConnectionId | null;
};

const PARAMS = { member: "m", feature: "f", external: "x", connection: "c" } as const;
/** The query parameter that named the Workspace before it had a path of its own. */
const LEGACY_WORKSPACE_PARAM = "w";

/**
 * `workspace`'s Feature map, with `place`'s Feature, External or Connection
 * selected when it names one. One place selects one thing: an External
 * before a Connection, a Connection before a Feature.
 */
export function workspaceMapUrl(workspace: string, place: Partial<WorkspaceMapPlace> = {}): string {
  return workspaceUrl(workspace, "map", place);
}

function withMapPlace(path: string, place: Partial<WorkspaceMapPlace>): string {
  const { member = null, feature = null, external = null, connection = null } = place;
  const selectsConnection = external === null && connection !== null;
  const selectsFeature = external === null && connection === null && member !== null && feature !== null;
  return withSearchParams(path, {
    [PARAMS.member]: selectsFeature ? member : undefined,
    [PARAMS.feature]: selectsFeature ? feature : undefined,
    [PARAMS.external]: external ?? undefined,
    [PARAMS.connection]: selectsConnection ? connection : undefined,
  });
}

function param(params: PageSearchParams | URLSearchParams, key: string): string | null {
  if (params instanceof URLSearchParams) return params.get(key);
  const value = params[key];
  return (Array.isArray(value) ? value[0] : value) ?? null;
}

/** `raw` as a minted id, ASCII case folded as reader-url.ts reads one, or null. */
function minted<Id extends string>(raw: string | null): Id | null {
  if (raw === null) return null;
  const id = raw.replace(/[a-z]+/g, (letters) => letters.toUpperCase());
  return hasMintedIdFormat(id) ? (id as Id) : null;
}

/**
 * The place a Feature map query names. What is not an id is dropped, and a
 * member or a Feature without the other selects nothing: the view then shows
 * the map with nothing selected, never an error.
 */
export function readWorkspaceMapPlace(params: PageSearchParams | URLSearchParams): WorkspaceMapPlace {
  const member = minted<ProjectId>(param(params, PARAMS.member));
  const feature = minted<FeatureId>(param(params, PARAMS.feature));
  // A key is checked against the Workspace's Externals when the map is read; an empty one names none.
  const external = param(params, PARAMS.external) || null;
  const connection = minted<ConnectionId>(param(params, PARAMS.connection));
  return external !== null
    ? { member: null, feature: null, external }
    : connection !== null
      ? { member: null, feature: null, connection }
      : member && feature
        ? { member, feature }
        : { member: null, feature: null };
}

/** `/wiki/workspace` and `/wiki/workspace/map`, under a `/p/<segment>` prefix or none. */
const LEGACY_PATH = /^(?:\/p\/[^/]+)?\/wiki\/workspace(\/map)?\/?$/;

/**
 * The canonical URL of a pre-COD-301 Workspace URL, or null when `url` is not
 * one. The project segment is ignored, never resolved: a Workspace never
 * belonged to the project it was served under. A URL that names no Workspace
 * goes to the list, where nothing is picked for the reader; one that names a
 * Workspace keeps it, and on the map keeps the selected Feature or External.
 */
export function legacyWorkspaceRedirect(url: URL): string | null {
  const match = LEGACY_PATH.exec(url.pathname);
  if (!match) return null;
  const workspace = url.searchParams.get(LEGACY_WORKSPACE_PARAM);
  if (!workspace) return WORKSPACES_URL;
  return match[1] ? workspaceMapUrl(workspace, readWorkspaceMapPlace(url.searchParams)) : workspaceUrl(workspace);
}
