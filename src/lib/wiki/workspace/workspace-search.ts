/**
 * **Workspace search**: one query, answered once per member by the
 * searches a single project already has, over Pages, capabilities, Features
 * and State charts, each against that member's own **WikiTarget**.
 *
 * Results stay grouped by member. They are not merged into one ranking: a
 * score is relative to its own corpus, and body search exposes none at all,
 * so any cross-member order would rank a large wiki over a small one for
 * reasons that have nothing to do with the query.
 *
 * Read-only, and isolated per member and per search: a member that cannot be
 * read is returned as its gap, and a search that fails is returned as a
 * failure beside whatever the other search found. Neither reaches the other
 * members.
 *
 * A hit opens under its member's own **Project id** (`/p/<projectId>/wiki/…`),
 * never under whichever project the app has current. A member whose wiki has
 * no Project id, or whose id the registry resolves to another checkout, says
 * so, and its hits are not opened anywhere: guessing would land the reader in
 * another project's Page of the same name.
 */

import type { GitPort } from "@/lib/git";
import type { ProjectId } from "@/lib/wiki/placement/policy";
import type { ResolvedMember } from "@/lib/projects/workspaces";
import { foldCase } from "@/lib/util/text-fold";
import { bodyQueryTokens, loadPageBodyCorpus, searchPageBodies, type BodyHit } from "@/lib/wiki/search/body-search";
import { searchMap, type ChartHit, type FeatureHit, type MapSearchIndex } from "@/lib/wiki/search/map-search";
import { loadMapSearchIndex, type ReadCharts } from "@/lib/wiki/search/map-search-index";
import { isValidSlug } from "@/lib/wiki/store/read";
import { parseReaderUrl, splitProjectPath } from "@/lib/wiki/placement/reader-url";
import { ASK_CHECKOUT_PARAM, readCheckoutToken, workspaceMemberId } from "./checkout-token";
import type { WorkspaceAskCitation } from "./workspace-url";
import { capabilitySearchHits, type CapabilityHit } from "@/lib/wiki/search/capability-search";
import { readWikiProjectId } from "@/lib/wiki/placement/policy";
import type { WikiTarget } from "@/lib/wiki/store/target";
import { accessMember, memberName, type MemberAccess, type MemberGap } from "./members";
import { registeredProjectResolver, type ProjectIdResolution } from "./project-checkouts";

/** Page passages one member answers with. */
export const WORKSPACE_PAGE_HITS = 5;
/** Capabilities one member answers with. */
export const WORKSPACE_CAPABILITY_HITS = 5;

export const WORKSPACE_MAP_HITS = 5;
type SearchKind = "pages" | "capabilities" | "features" | "charts";
export type MemberSearchFailure = { search: SearchKind | "map"; message: string };

export type MemberSearchResult = {
  identity: string;
  memberId: string;
  checkout: string | null;
  name: string;
  /** The member's source root; null when the project is not registered. */
  path: string | null;
  /** The Project id a hit opens under; null when there is none to open it under. */
  projectId: ProjectId | null;
  /** Why the member's hits cannot be opened; null when they can, or when it was not searched. */
  unopenable: string | null;
  /** Why this member was not searched; null when it was. */
  gap: MemberGap | null;
  pages: BodyHit[];
  capabilities: CapabilityHit[];
  features: FeatureHit[];
  charts: ChartHit[];
  truncated: SearchKind[];
  /** A search that ran and failed, beside whatever the other one found. */
  failures: MemberSearchFailure[];
};

/** What `/api/workspaces/search` answers: every member, in the workspace's order. */
export type WorkspaceSearchAnswer = { members: MemberSearchResult[] };

/** Accept only reader targets produced by search. A legacy Page can still
 * have a storage slug. Preserve the matched section or chart focus, and
 * supply all checkout and return fields from the checked outer link. */
export function searchDestination(workspace: string, hit: WorkspaceAskCitation, query: string): string | null {
  if (!hit.url.startsWith("/p/") || /[\\\r\n\t#]/.test(hit.url)) return null;
  const url = new URL(hit.url, "http://reader.local");
  const { projectId, wikiPath } = splitProjectPath(url.pathname);
  if (!projectId || projectId !== hit.projectId) return null;
  const parsed = parseReaderUrl(url.pathname, url.searchParams);
  const legacy = wikiPath.match(/^\/wiki\/([^/]+)$/)?.[1];
  if (parsed.kind === "canonical") {
    if (!["page", "feature", "state-chart"].includes(parsed.target.kind)) return null;
  } else if (!legacy || !isValidSlug(legacy)) return null;
  for (const key of url.searchParams.keys()) {
    if (!["h", "state", "transition"].includes(key)) return null;
  }
  url.searchParams.set(ASK_CHECKOUT_PARAM, hit.checkout);
  url.searchParams.set("searchWorkspace", workspace);
  url.searchParams.set("searchMember", hit.memberId);
  url.searchParams.set("q", query);
  return url.pathname + url.search;
}

/** Independently fallible sources, all read-only. */
type Searches = {
  pages: (target: WikiTarget, query: string) => Promise<BodyHit[]>;
  capabilities: (target: WikiTarget, query: string) => Promise<CapabilityHit[]>;
  map: (target: WikiTarget) => Promise<MapSearchIndex>;
};

const readChartModels: ReadCharts = async source => {
  const { checkPageRenderability } = await import("@/lib/wiki/page/renderability");
  const read = await checkPageRenderability(source);
  return read.ok ? { ok: true, charts: read.stateCharts } : { ok: false, errors: read.errors };
};

function systemSearches(git: GitPort | undefined, readCharts: ReadCharts = readChartModels): Searches {
  return {
    // Relaxed like the Live endpoint's `search_wiki`: a reader types a phrase
    // here, and a partial hit names what it is `missing`.
    pages: async (target, query) => {
      const corpus = await loadPageBodyCorpus(target.wikiDir);
      const tokens = bodyQueryTokens(query);
      const titles = corpus.filter(doc => tokens.every(term => foldCase(doc.title).includes(term)));
      const bodies = searchPageBodies(corpus, query, { limit: WORKSPACE_PAGE_HITS + 1, relax: true });
      const bySlug = new Map(bodies.map(hit => [hit.slug, hit]));
      const hits = new Map(titles.map(doc => [doc.slug, bySlug.get(doc.slug) ?? {
        id: doc.id, slug: doc.slug, pageTitle: doc.title, heading: null, passage: "Page title", missing: [],
      }]));
      for (const hit of bodies) hits.set(hit.slug, hit);
      return [...hits.values()];
    },
    map: target => loadMapSearchIndex(target.wikiDir, readCharts),
    capabilities: (target, query) =>
      capabilitySearchHits(target.cwd, target.wikiDir, query, {
        limit: WORKSPACE_CAPABILITY_HITS + 1,
        ...(git ? { git } : {}),
      }),
  };
}

type ResolveProjectId = (id: ProjectId) => Promise<ProjectIdResolution>;

/**
 * Where a member's hits open: its wiki's Project id, when the registry
 * resolves that id to this member's own checkout. Otherwise why not.
 */
async function openingOf(
  access: Extract<MemberAccess, { ok: true }>,
  resolve: ResolveProjectId,
): Promise<{ projectId: ProjectId | null; unopenable: string | null }> {
  const reading = await readWikiProjectId(access.target.wikiDir);
  if (reading.kind !== "valid") {
    return {
      projectId: null,
      unopenable:
        reading.kind === "absent"
          ? "This wiki has no Project id yet, so its results cannot be opened under it."
          : "This wiki's Project id cannot be read, so its results cannot be opened under it.",
    };
  }
  const resolution = await resolve(reading.id);
  if (resolution.kind === "resolved" && resolution.checkout.project.path === access.project.path &&
    resolution.checkout.wikiDir === access.target.wikiDir) {
    return { projectId: reading.id, unopenable: null };
  }
  return {
    projectId: null,
    unopenable:
      resolution.kind === "ambiguous"
        ? `Several registered checkouts hold this wiki's Project id ${reading.id}. Choose one to serve it before opening a result.`
        : resolution.kind === "resolved"
          ? `This wiki's Project id ${reading.id} opens ${resolution.checkout.project.path}, another checkout.`
          : `No registered project serves this wiki's Project id ${reading.id}.`,
  };
}

async function searchMember(
  member: ResolvedMember,
  query: string,
  searches: Searches,
  resolve: ResolveProjectId,
  workspaceId: string,
): Promise<MemberSearchResult> {
  const access = await accessMember(member);
  const base: MemberSearchResult = {
    identity: member.identity,
    memberId: workspaceMemberId(workspaceId, member.identity),
    name: memberName(member),
    path: access.project?.path ?? null,
    projectId: null, checkout: null, unopenable: null, gap: null,
    pages: [], capabilities: [], features: [], charts: [], failures: [], truncated: [],
  };
  if (!access.ok) return { ...base, gap: access.gap };

  const opening = await openingOf(access, resolve).catch(() => ({
    projectId: null, unopenable: "Could not check which checkout serves this Project id.",
  }));
  const checkout = opening.projectId ? await readCheckoutToken(opening.projectId, access.target) : null;
  const failures: MemberSearchFailure[] = [];
  const guarded = async <T>(
    search: MemberSearchFailure["search"],
    message: string,
    run: () => Promise<T>,
    fallback: T,
  ): Promise<T> => {
    try {
      return await run();
    } catch (error) {
      console.warn(`codewiki: workspace ${search} search failed for ${access.target.cwd}:`, error);
      failures.push({ search, message });
      return fallback;
    }
  };
  const [pages, capabilities, index] = await Promise.all([
    guarded("pages", "Page search could not read this wiki", () => searches.pages(access.target, query), []),
    guarded("capabilities", "Capability search could not read this wiki", () =>
      searches.capabilities(access.target, query), []),
    guarded("map", "Feature and State chart search could not read this wiki", () => searches.map(access.target), null),
  ]);
  // A path can be replaced while the independent indexes load. Never
  // combine one checkout's hits with a token read from its replacement.
  if (index?.unreadableMap) failures.push({ search: "features", message: "The Feature map could not be read." });
  if (index?.skippedChartPages) failures.push({
    search: "charts", message: `State chart search skipped ${index.skippedChartPages} unreadable Pages or Pages without ids.`,
  });
  const { features, charts } = index ? searchMap(index, query) : { features: [], charts: [] };
  failures.sort((a, b) => a.search.localeCompare(b.search));
  const truncated: SearchKind[] = [];
  const limited = <T>(kind: SearchKind, hits: T[], limit: number) => {
    if (hits.length > limit) truncated.push(kind);
    return hits.slice(0, limit);
  };
  return {
    ...base, ...opening, checkout, failures, truncated,
    pages: limited("pages", pages, WORKSPACE_PAGE_HITS),
    capabilities: limited("capabilities", capabilities, WORKSPACE_CAPABILITY_HITS),
    features: limited("features", features, WORKSPACE_MAP_HITS),
    charts: limited("charts", charts, WORKSPACE_MAP_HITS),
  };
}

/**
 * Search every member for `query`. A query with nothing to match on answers
 * no members at all, the way the single-project search answers no hits.
 */
export async function searchWorkspace(
  members: readonly ResolvedMember[],
  query: string,
  opts: {
    workspaceId?: string;
    readCharts?: ReadCharts;
    git?: GitPort;
    searches?: Partial<Searches>;
    resolveProjectId?: ResolveProjectId;
  } = {},
): Promise<WorkspaceSearchAnswer> {
  if (bodyQueryTokens(query).length === 0) return { members: [] };
  const searches = { ...systemSearches(opts.git, opts.readCharts), ...opts.searches };
  const before = opts.resolveProjectId ?? registeredProjectResolver();
  const results = await Promise.all(members.map(member => searchMember(member, query, searches, before, opts.workspaceId ?? "")));

  // Take a new snapshot only once all searches have finished. A slow member's
  // results must not be validated against another member's earlier binding.
  const after = opts.resolveProjectId ?? registeredProjectResolver();
  const checked = await Promise.all(results.map(async (result, index): Promise<MemberSearchResult> => {
    if (!result.projectId) return result;
    const access = await accessMember(members[index]!);
    const opening = access.ok ? await openingOf(access, after).catch(() => null) : null;
    if (access.ok && result.checkout && result.projectId === opening?.projectId &&
      await readCheckoutToken(result.projectId, access.target) === result.checkout) return result;
    return {
      ...result, projectId: null, checkout: null, unopenable: "The checkout changed during search. Search again.",
      pages: [], capabilities: [], features: [], charts: [], failures: [], truncated: [],
    };
  }));
  return { members: checked };
}
