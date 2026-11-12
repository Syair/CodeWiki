/**
 * **Workspace search** (ADR-0071): one query, answered once per member by the
 * two searches a single project already has, body search over Page prose and
 * **Capability search**, each against that member's own **WikiTarget**.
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
 */

import type { GitPort } from "@/lib/git";
import type { ResolvedMember } from "@/lib/projects/workspaces";
import { bodyQueryTokens, pageBodyHits, type BodyHit } from "@/lib/wiki/search/body-search";
import { capabilitySearchHits, type CapabilityHit } from "@/lib/wiki/search/capability-search";
import type { WikiTarget } from "@/lib/wiki/store/target";
import { accessMember, memberName, type MemberGap } from "./members";

/** Page passages one member answers with. */
export const WORKSPACE_PAGE_HITS = 5;
/** Capabilities one member answers with. */
export const WORKSPACE_CAPABILITY_HITS = 5;

export type MemberSearchFailure = { search: "pages" | "capabilities"; message: string };

export type MemberSearchResult = {
  identity: string;
  name: string;
  /** The source root to switch to when a hit is opened; null when the project is not registered. */
  path: string | null;
  /** Why this member was not searched; null when it was. */
  gap: MemberGap | null;
  pages: BodyHit[];
  capabilities: CapabilityHit[];
  /** A search that ran and failed, beside whatever the other one found. */
  failures: MemberSearchFailure[];
};

/** What `/api/workspaces/search` answers: every member, in the workspace's order. */
export type WorkspaceSearchAnswer = { members: MemberSearchResult[] };

/** The two searches, injectable so a test can fail one without a broken wiki on disk. */
type Searches = {
  pages: (target: WikiTarget, query: string) => Promise<BodyHit[]>;
  capabilities: (target: WikiTarget, query: string) => Promise<CapabilityHit[]>;
};

function systemSearches(git: GitPort | undefined): Searches {
  return {
    // Relaxed like the Live endpoint's `search_wiki`: a reader types a phrase
    // here, and a partial hit names what it is `missing`.
    pages: (target, query) =>
      pageBodyHits(target.wikiDir, query, { limit: WORKSPACE_PAGE_HITS, relax: true }),
    capabilities: (target, query) =>
      capabilitySearchHits(target.cwd, target.wikiDir, query, {
        limit: WORKSPACE_CAPABILITY_HITS,
        ...(git ? { git } : {}),
      }),
  };
}

async function searchMember(
  member: ResolvedMember,
  query: string,
  searches: Searches,
): Promise<MemberSearchResult> {
  const access = await accessMember(member);
  const base = {
    identity: member.identity,
    name: memberName(member),
    path: access.project?.path ?? null,
  };
  if (!access.ok) return { ...base, gap: access.gap, pages: [], capabilities: [], failures: [] };

  const failures: MemberSearchFailure[] = [];
  const guarded = async <T>(
    search: MemberSearchFailure["search"],
    message: string,
    run: () => Promise<T[]>,
  ): Promise<T[]> => {
    try {
      return await run();
    } catch (error) {
      // The thrown text stays server-side, like any unauthored error.
      console.warn(`codewiki: workspace ${search} search failed for ${access.target.cwd}:`, error);
      failures.push({ search, message });
      return [];
    }
  };
  const [pages, capabilities] = await Promise.all([
    guarded("pages", "Page search could not read this wiki", () =>
      searches.pages(access.target, query),
    ),
    guarded("capabilities", "Capability search could not read this wiki", () =>
      searches.capabilities(access.target, query),
    ),
  ]);
  failures.sort((a, b) => a.search.localeCompare(b.search));
  return { ...base, gap: null, pages, capabilities, failures };
}

/**
 * Search every member for `query`. A query with nothing to match on answers
 * no members at all, the way the single-project search answers no hits.
 */
export async function searchWorkspace(
  members: readonly ResolvedMember[],
  query: string,
  opts: { git?: GitPort; searches?: Partial<Searches> } = {},
): Promise<WorkspaceSearchAnswer> {
  if (bodyQueryTokens(query).length === 0) return { members: [] };
  const searches = { ...systemSearches(opts.git), ...opts.searches };
  return {
    members: await Promise.all(members.map((member) => searchMember(member, query, searches))),
  };
}
