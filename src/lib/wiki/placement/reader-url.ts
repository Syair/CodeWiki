/**
 * The canonical reader URL (CONTEXT.md, **Project id**): how a link names its
 * project.
 *
 * Every canonical URL is `/p/<projectId>` followed by the project-relative
 * `/wiki/...` URL the reader has always used. `canonicalPageUrl` and the
 * Routing map's `url` therefore stay project-relative, and {@link inProject}
 * is the one place the prefix is added.
 *
 * Parsing says what a URL names and nothing more. The Project id it yields is
 * resolved to a checkout by `resolveProjectId`, whose answer is one checkout,
 * several or none. Nothing here reads the registry, so a URL that names a
 * project cannot fall back to the app's current one, and a legacy `/wiki/...`
 * URL is reported as naming no project, never given one.
 *
 * Free of Node imports, because link builders in client components use it.
 * That is why the id brands arrive as types and are read by format here,
 * rather than through `parseProjectId`, whose file reaches `node:fs`.
 */

import {
  hasMintedIdFormat,
  hasStateChartIdFormat,
  type MintedId,
  type PageId,
} from "@/lib/wiki/page/id-format";
import {
  canonicalPageUrl,
  parseCanonicalPageSegment,
  withSearchParams,
  type PageSearchParams,
} from "@/lib/wiki/page/page-url";
import { slugify } from "@/lib/wiki/page/slug";
import { STATIC_WIKI_ROUTE_SLUGS } from "@/lib/wiki/store/static-routes";
import type { FeatureDomainId, FeatureId } from "@/lib/wiki/feature-map/id";
import { NO_DOMAIN, type DomainKey } from "@/lib/wiki/feature-map/layers";
import type { ProjectId } from "./policy";

const PROJECT_SEGMENT = "p";
const WIKI_SEGMENT = "wiki";
const FEATURES_SEGMENT = "features";
const CHART_SEGMENT = "chart";

/** A project-relative reader URL: `/wiki` itself or anything under it, and not `/wikis`. */
const WIKI_URL = /^\/wiki(?=$|[/?#])/;

/** Every static route but the Feature map, which is a target of its own. */
type StaticWikiRoute = Exclude<(typeof STATIC_WIKI_ROUTE_SLUGS)[number], typeof FEATURES_SEGMENT>;

/** The state or the transition a State chart URL points at. One object, so a URL names at most one. */
export type ChartFocus = { kind: "state" | "transition"; id: string };

/**
 * What a canonical URL names inside its project. Identity only: the
 * descriptive slug of a Page or Feature segment is not part of it, so two URLs
 * that differ in the slug alone name the same target.
 *
 * `returnTo` is the Feature a reader came from. It is context for the way
 * back to the Feature map and never part of what the URL identifies.
 */
export type ReaderTarget =
  | { kind: "page"; pageId: PageId; section: string | null; returnTo: FeatureId | null }
  | { kind: "feature-map" }
  | { kind: "feature"; featureId: FeatureId }
  | {
      kind: "state-chart";
      pageId: PageId;
      chartId: string;
      focus: ChartFocus | null;
      returnTo: FeatureId | null;
    }
  /** An application route under a project, such as `/p/<projectId>/wiki/plan`. */
  | { kind: "static-route"; route: StaticWikiRoute };

export type ReaderUrl =
  | { kind: "canonical"; projectId: ProjectId; target: ReaderTarget }
  /** A `/wiki/...` URL from before the project segment. It names no project. */
  | { kind: "legacy" }
  /** Not a reader URL of either form, or one whose path is malformed. */
  | { kind: "not-canonical" };

/** Search params as a Next page receives them, or as a `URL` holds them. */
export type ReaderSearchParams = PageSearchParams | URLSearchParams;

const NOT_CANONICAL: ReaderUrl = { kind: "not-canonical" };

/**
 * Chart ids, state ids and transition ids take the format the State chart
 * model requires of them, so a URL can only name an id a chart could hold.
 */
const isChartScopedId = hasStateChartIdFormat;

function requireChartScopedId(id: string, what: string): string {
  if (!isChartScopedId(id)) {
    throw new Error(`${JSON.stringify(id)} is not a ${what} a reader URL can carry`);
  }
  return id;
}

/**
 * Prefix a project-relative `/wiki/...` URL with the project it belongs to,
 * keeping its query and fragment as they are. Throws for any other URL: the
 * prefix would turn an API path or an external link into a reader URL.
 */
export function inProject(projectId: ProjectId, wikiUrl: string): string {
  if (!WIKI_URL.test(wikiUrl)) {
    throw new Error(`${JSON.stringify(wikiUrl)} is not a project-relative /wiki URL`);
  }
  return `/${PROJECT_SEGMENT}/${projectId}${wikiUrl}`;
}

/**
 * `wikiUrl` as a link inside the reader that serves `projectId`: prefixed for
 * a project that has a Project id, and unchanged for one that has none, whose
 * reader is still the legacy `/wiki/...` tree.
 */
export function scopedWikiUrl(projectId: ProjectId | null, wikiUrl: string): string {
  return projectId ? inProject(projectId, wikiUrl) : wikiUrl;
}

/**
 * The project a URL path names and the project-relative `/wiki/...` path
 * under it, whatever that path targets. Looser than {@link parseReaderUrl} on
 * purpose: a link builder and the API transport need the tab's project on
 * every route under it, a 404 included. A legacy path names no project and is
 * returned as it is.
 */
export function splitProjectPath(pathname: string): { projectId: ProjectId | null; wikiPath: string } {
  const match = /^\/p\/([^/]+)(\/wiki(?:\/.*)?)$/.exec(pathname);
  const projectId = match ? parseProjectSegment(match[1]) : null;
  return match && projectId ? { projectId, wikiPath: match[2] } : { projectId: null, wikiPath: pathname };
}

/** The Project id a `/p/<segment>` path segment spells, or null when it spells none. */
export function parseProjectSegment(segment: string): ProjectId | null {
  try {
    return mintedId<ProjectId>(decodeURIComponent(segment));
  } catch {
    return null;
  }
}

/*
 * Each target has two builders. The `...WikiUrl` form is project-relative,
 * which is what the reader's link layer takes and what a redirect inside one
 * project compares. The other form names the project, for a link that leaves
 * the app or crosses projects.
 */

type PageLinkOptions = {
  section?: string;
  returnTo?: FeatureId;
  /** Open the Page with its freshness dialog showing. */
  freshness?: boolean;
};
type ChartLinkOptions = { focus?: ChartFocus; returnTo?: FeatureId };

/** The query that opens a Page with its freshness dialog showing (`?freshness=open`). */
export const FRESHNESS_PARAM = "freshness";
export const FRESHNESS_OPEN = "open";

/** A Page, optionally at one of its H2 sections (`?h=<heading text>`). */
export function pageWikiUrl(
  page: { id: PageId; title: string },
  opts: PageLinkOptions = {},
): string {
  return withSearchParams(canonicalPageUrl(page), {
    h: opts.section || undefined,
    feature: opts.returnTo,
    [FRESHNESS_PARAM]: opts.freshness ? FRESHNESS_OPEN : undefined,
  });
}

export function readerPageUrl(
  projectId: ProjectId,
  page: { id: PageId; title: string },
  opts: PageLinkOptions = {},
): string {
  return inProject(projectId, pageWikiUrl(page, opts));
}

/**
 * Where a reader stands on the Feature map below a Feature. All of it is
 * view state and no part of what the URL names, kept in the URL so the
 * browser's back button and a copied link restore it:
 *
 * - `domain`: the Feature domain the Feature map is opened on, or `NO_DOMAIN`
 *   for the Features of no Feature domain. Absent on the first level.
 * - `list`: the map read as a list, every Feature on one screen.
 * - `overview`: every hand-over path of the map in one diagram.
 * - `open`: the nested Feature domains a reader expanded in that list.
 */
export type FeatureMapPlace = {
  domain?: DomainKey | null;
  list?: boolean;
  overview?: boolean;
  open?: readonly FeatureDomainId[];
};

/** The Feature map, at the level and in the form `place` says. */
export function featureMapWikiUrl(place: FeatureMapPlace = {}): string {
  const { domain, list = false, overview = false, open = [] } = place;
  return withSearchParams(`/${WIKI_SEGMENT}/${FEATURES_SEGMENT}`, {
    [VIEW_PARAM]: list ? LIST_VIEW : overview ? OVERVIEW_VIEW : undefined,
    // The list and the overview show every Feature domain, so they have no level to keep.
    [DOMAIN_PARAM]: list || overview ? undefined : (domain ?? undefined),
    [OPEN_PARAM]: list && open.length > 0 ? open.join(OPEN_SEPARATOR) : undefined,
  });
}

export function featureMapUrl(projectId: ProjectId, checkout?: string): string {
  return inProject(projectId, withSearchParams(featureMapWikiUrl(), { checkout }));
}

/**
 * A Feature: the last level of the map. Its URL carries no view state, so
 * every link to one Feature, from the map, a Page, a State chart or a search
 * result, is the same URL.
 */
export function featureWikiUrl(feature: { featureId: FeatureId; name: string }): string {
  return `/${WIKI_SEGMENT}/${FEATURES_SEGMENT}/${slugify(feature.name)}--${feature.featureId}`;
}

/**
 * A Feature selected in the overview: its own URL, which the overview keeps
 * around it. The only Feature URL that carries a view, and only the one the
 * overview's own links make.
 */
export function overviewFeatureWikiUrl(feature: { featureId: FeatureId; name: string }): string {
  return withSearchParams(featureWikiUrl(feature), { [VIEW_PARAM]: OVERVIEW_VIEW });
}

export function featureUrl(
  projectId: ProjectId,
  feature: { featureId: FeatureId; name: string },
  checkout?: string,
): string {
  return inProject(projectId, withSearchParams(featureWikiUrl(feature), { checkout }));
}

const VIEW_PARAM = "view";
const LIST_VIEW = "list";
const OVERVIEW_VIEW = "overview";
const DOMAIN_PARAM = "domain";
const OPEN_PARAM = "open";
/** Not a character of a minted id, and one a query string carries unescaped. */
const OPEN_SEPARATOR = ".";

/**
 * The place a Feature map URL names. Anything that is not a minted id is
 * dropped: the view opens only Feature domains its map holds, so a stale id
 * costs nothing either. `open` holds each Feature domain once, in the URL's
 * order.
 */
export function readFeatureMapPlace(params: ReaderSearchParams): Required<FeatureMapPlace> {
  const list = param(params, VIEW_PARAM) === LIST_VIEW;
  const overview = param(params, VIEW_PARAM) === OVERVIEW_VIEW;
  const rawDomain = param(params, DOMAIN_PARAM);
  const domain =
    list || overview || rawDomain === null
      ? null
      : rawDomain === NO_DOMAIN
        ? NO_DOMAIN
        : mintedId<FeatureDomainId>(rawDomain);
  const open = list
    ? (param(params, OPEN_PARAM) ?? "")
        .split(OPEN_SEPARATOR)
        .flatMap((raw) => mintedId<FeatureDomainId>(raw) ?? [])
    : [];
  return { domain, list, overview, open: [...new Set(open)] };
}

/** The Feature a reader came from, when the URL carries one (`?feature=<featureId>`). */
export function readReturnContext(params: ReaderSearchParams): FeatureId | null {
  return returnContext(params);
}

/** A State chart of its owner Page, optionally at one state or one transition. */
export function stateChartWikiUrl(
  page: { id: PageId; title: string },
  chartId: string,
  opts: ChartLinkOptions = {},
): string {
  const chart = encodeURIComponent(requireChartScopedId(chartId, "chart id"));
  const { focus } = opts;
  return withSearchParams(`${canonicalPageUrl(page)}/${CHART_SEGMENT}/${chart}`, {
    // The focus kind is the query parameter's name.
    ...(focus ? { [focus.kind]: requireChartScopedId(focus.id, `${focus.kind} id`) } : {}),
    feature: opts.returnTo,
  });
}

export function stateChartUrl(
  projectId: ProjectId,
  page: { id: PageId; title: string },
  chartId: string,
  opts: ChartLinkOptions = {},
): string {
  return inProject(projectId, stateChartWikiUrl(page, chartId, opts));
}

/** The state or the transition a State chart URL points at, when it names exactly one. */
export function readChartFocus(params: ReaderSearchParams): ChartFocus | null {
  return chartFocus(params);
}

/**
 * The id a Feature segment (`<name-slug>--<featureId>`) names, whatever its
 * slug says, or null when the segment is not one.
 */
export function parseFeatureSegment(segment: string): FeatureId | null {
  return labelledId<FeatureId>(segment);
}

/**
 * What `pathname` names, with the refinements its search params add.
 * `pathname` is the URL's own path, still percent-encoded.
 *
 * The path decides identity and is read strictly: a Project id, Page id or
 * Feature id that is not one makes the URL `not-canonical`. The query only
 * refines a target that the path already named, so a refinement that is
 * malformed, or a state and a transition given together, is read as absent.
 */
export function parseReaderUrl(
  pathname: string,
  searchParams: ReaderSearchParams = {},
): ReaderUrl {
  if (WIKI_URL.test(pathname)) return { kind: "legacy" };

  const segments = decodedSegments(pathname);
  if (!segments) return NOT_CANONICAL;
  const [root, rawProjectId, wiki, ...targetPath] = segments;
  if (root !== PROJECT_SEGMENT || rawProjectId === undefined || wiki !== WIKI_SEGMENT) {
    return NOT_CANONICAL;
  }

  const projectId = mintedId<ProjectId>(rawProjectId);
  if (!projectId) return NOT_CANONICAL;
  const target = readTarget(targetPath, searchParams);
  return target ? { kind: "canonical", projectId, target } : NOT_CANONICAL;
}

function readTarget(path: readonly string[], params: ReaderSearchParams): ReaderTarget | null {
  switch (path.length) {
    case 1: {
      const [segment] = path;
      if (segment === FEATURES_SEGMENT) return { kind: "feature-map" };
      if (isStaticWikiRoute(segment)) return { kind: "static-route", route: segment };
      const pageId = labelledId<PageId>(segment);
      if (!pageId) return null;
      return {
        kind: "page",
        pageId,
        section: param(params, "h") || null,
        returnTo: returnContext(params),
      };
    }
    case 2: {
      const [features, segment] = path;
      const featureId = features === FEATURES_SEGMENT ? labelledId<FeatureId>(segment) : null;
      return featureId ? { kind: "feature", featureId } : null;
    }
    case 3: {
      const [segment, chart, chartId] = path;
      if (chart !== CHART_SEGMENT || !isChartScopedId(chartId)) return null;
      const pageId = labelledId<PageId>(segment);
      if (!pageId) return null;
      return {
        kind: "state-chart",
        pageId,
        chartId,
        focus: chartFocus(params),
        returnTo: returnContext(params),
      };
    }
    default:
      return null;
  }
}

function chartFocus(params: ReaderSearchParams): ChartFocus | null {
  const state = param(params, "state");
  const transition = param(params, "transition");
  // Both at once is a contradiction, and nothing here picks a side.
  if (state !== null && transition !== null) return null;
  const focus: ChartFocus | null =
    state !== null
      ? { kind: "state", id: state }
      : transition !== null
        ? { kind: "transition", id: transition }
        : null;
  return focus && isChartScopedId(focus.id) ? focus : null;
}

function returnContext(params: ReaderSearchParams): FeatureId | null {
  const raw = param(params, "feature");
  return raw === null ? null : mintedId<FeatureId>(raw);
}

function isStaticWikiRoute(segment: string): segment is StaticWikiRoute {
  return segment !== FEATURES_SEGMENT && (STATIC_WIKI_ROUTE_SLUGS as readonly string[]).includes(segment);
}

/**
 * The id a `<descriptive-slug>--<id>` segment names, whatever its slug says.
 * The grammar is the Page permalink's. Every minted id shares one format, so
 * the same grammar reads a Feature segment, and the position in the path is
 * what says which kind the id is.
 */
function labelledId<Id extends MintedId<string>>(segment: string): Id | null {
  if (!parseCanonicalPageSegment(segment)) return null;
  return mintedId<Id>(segment.slice(segment.lastIndexOf("--") + 2));
}

/**
 * `raw` as a minted id, or null. Case is not identity, as it never was for a
 * Page id in a URL, but only ASCII case is folded: `toUpperCase` would turn
 * a look-alike such as `ſ` into a letter of the alphabet and so accept an id
 * the URL does not hold.
 */
function mintedId<Id extends MintedId<string>>(raw: string): Id | null {
  const id = raw.replace(/[a-z]+/g, (letters) => letters.toUpperCase());
  return hasMintedIdFormat(id) ? (id as Id) : null;
}

function decodedSegments(pathname: string): string[] | null {
  if (!pathname.startsWith("/")) return null;
  try {
    return pathname
      .slice(1)
      .split("/")
      .map((segment) => decodeURIComponent(segment));
  } catch {
    // A stray `%` is not an encoding of anything.
    return null;
  }
}

function param(params: ReaderSearchParams, key: string): string | null {
  if (params instanceof URLSearchParams) return params.get(key);
  const value = params[key];
  return (Array.isArray(value) ? value[0] : value) ?? null;
}
