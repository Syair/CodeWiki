/**
 * **Workspace search**: one query, answered once per member by the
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
import { bodyQueryTokens, pageBodyHits, type BodyHit } from "@/lib/wiki/search/body-search";
import { capabilitySearchHits, type CapabilityHit } from "@/lib/wiki/search/capability-search";
import { readWikiProjectId } from "@/lib/wiki/placement/policy";
import type { WikiTarget } from "@/lib/wiki/store/target";
import { accessMember, memberName, type MemberAccess, type MemberGap } from "./members";
import { resolveRegisteredProjectId, type ProjectIdResolution } from "./project-checkouts";

/** Page passages one member answers with. */
export const WORKSPACE_PAGE_HITS = 5;
/** Capabilities one member answers with. */
export const WORKSPACE_CAPABILITY_HITS = 5;

export type MemberSearchFailure = { search: "pages" | "capabilities"; message: string };

export type MemberSearchResult = {
  identity: string;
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
  if (resolution.kind === "resolved" && resolution.checkout.project.path === access.project.path) {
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
): Promise<MemberSearchResult> {
  const access = await accessMember(member);
  const base = {
    identity: member.identity,
    name: memberName(member),
    path: access.project?.path ?? null,
  };
  if (!access.ok) {
    return { ...base, projectId: null, unopenable: null, gap: access.gap, pages: [], capabilities: [], failures: [] };
  }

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
  const [opening, pages, capabilities] = await Promise.all([
    openingOf(access, resolve),
    guarded("pages", "Page search could not read this wiki", () =>
      searches.pages(access.target, query),
    ),
    guarded("capabilities", "Capability search could not read this wiki", () =>
      searches.capabilities(access.target, query),
    ),
  ]);
  failures.sort((a, b) => a.search.localeCompare(b.search));
  return { ...base, ...opening, gap: null, pages, capabilities, failures };
}

/**
 * Search every member for `query`. A query with nothing to match on answers
 * no members at all, the way the single-project search answers no hits.
 */
export async function searchWorkspace(
  members: readonly ResolvedMember[],
  query: string,
  opts: { git?: GitPort; searches?: Partial<Searches>; resolveProjectId?: ResolveProjectId } = {},
): Promise<WorkspaceSearchAnswer> {
  if (bodyQueryTokens(query).length === 0) return { members: [] };
  const searches = { ...systemSearches(opts.git), ...opts.searches };
  const resolve = opts.resolveProjectId ?? resolveRegisteredProjectId;
  return {
    members: await Promise.all(members.map((member) => searchMember(member, query, searches, resolve))),
  };
}
