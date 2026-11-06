import type { PageDoc } from "@/lib/wiki/store/wiki-pages";
import { withStructuralChange, type StructuralOutcome } from "@/lib/wiki/publication/commit";
import { prepareStructural, type PublicationIntent } from "@/lib/wiki/publication/publication";
import { StructuralRefusal } from "@/lib/wiki/publication/publication-errors";
import { joinPage } from "@/lib/wiki/page/frontmatter";
import type { GitPort } from "@/lib/git";
import { newPageId } from "@/lib/wiki/page/id";
import { slugify } from "@/lib/wiki/page/slug";
import { isValidSlug, listSlugs } from "@/lib/wiki/store/read";
import {
  rewriteCrossLinkId,
  unwrapCrossLinkId,
} from "@/lib/wiki/store/crosslinks";
import {
  buildAreaRefreshPlan,
  type AreaRefreshPlan,
  type AreaRefreshStrategy,
  type AreaSuccessor,
} from "./refresh-areas";
import { areaRefreshToken, type NamedNewArea } from "./refresh-areas-service";
import { buildCoverageGraph, computeCoverage, type CoverageReport } from "@/lib/wiki/coverage/coverage";
import { validateAreaNames } from "@/lib/wiki/planning/area-naming";
import { loadOrBuildRoutingMapReadOnly, type RoutingMap } from "@/lib/wiki/store/routing-map";
import { fileReferences } from "@/lib/wiki/page/file-references";
import { pagePath } from "@/lib/wiki/store/layout";

export type ApplyAreaRefreshResult = {
  map: RoutingMap;
  assigned: number;
  created: { id: string; slug: string; title: string }[];
  refreshed: string[];
  dissolved: string[];
};

function uniqueSlug(title: string, taken: Set<string>): string {
  const base = slugify(title);
  let slug = base;
  let suffix = 2;
  while (!isValidSlug(slug) || taken.has(slug)) slug = `${base}-${suffix++}`;
  taken.add(slug);
  return slug;
}

function addFileReference(doc: PageDoc, path: string): void {
  const references = Array.isArray(doc.data.references)
    ? doc.data.references
    : [];
  if (
    references.some(
      (reference) =>
        typeof reference === "object" &&
        reference !== null &&
        (reference as { path?: unknown }).path === path,
    )
  ) {
    return;
  }
  references.push({ kind: "file", path });
  doc.data.references = references;
}

/**
 * Rank of the claim an intent makes about a Page, strongest first. One pass can
 * touch a Page twice — a reclustered Area whose overview also links to a
 * dissolved Area — and the strongest claim has to win. Recording them in
 * program order instead would let a link rewrite silently downgrade a
 * jurisdiction edit, publishing the Area's new file set with hash-less
 * citations against an unadvanced anchor: the exact bug ADR-0047 exists to
 * retire.
 */
const INTENT_STRENGTH: Record<string, number> = {
  "area-jurisdiction": 2,
  "link-rebind": 1,
  "structural-move": 0,
};

function recordIntent(
  changed: Map<PageDoc, PublicationIntent>,
  doc: PageDoc,
  intent: PublicationIntent,
): void {
  const existing = changed.get(doc);
  if (
    existing &&
    (INTENT_STRENGTH[existing.kind] ?? 0) >= (INTENT_STRENGTH[intent.kind] ?? 0)
  ) {
    return;
  }
  changed.set(doc, intent);
}

function successorId(
  successor: AreaSuccessor | null,
  newIds: Map<string, string>,
): string | null {
  if (!successor) return null;
  return successor.kind === "existing"
    ? successor.areaId
    : (newIds.get(successor.key) ?? null);
}

/**
 * A freshly minted Area page. Identity and the Freshness anchor are left off:
 * Publication stamps both from the intent below, so this shape carries only
 * what the reviewed plan decided (ADR-0047).
 */
function newAreaDoc(input: {
  wikiDir: string;
  area: NamedNewArea;
  slug: string;
  id: string;
}): PageDoc {
  return {
    id: input.id,
    slug: input.slug,
    path: pagePath(input.wikiDir, input.slug),
    data: {
      title: input.area.title,
      type: "overview",
      purpose: input.area.purpose,
      references: fileReferences(input.area.files),
    },
    body: `${input.area.purpose.trim()}\n`,
    // Not on disk yet: a create, with no evidence of its own to protect.
    source: null,
  };
}

/**
 * Apply an already-reviewed Refresh Areas plan in one structural commit.
 * Assign permits a selected subset; re-cluster is deliberately all-or-nothing
 * because a partial partition would create overlapping or missing jurisdiction.
 */
export async function applyAreaRefresh(input: {
  wikiDir: string;
  plan: AreaRefreshPlan;
  names: NamedNewArea[];
  /** Source root: the WikiTarget half Publication resolves the anchor against. */
  cwd: string;
  git?: GitPort;
  selectedAssignments?: string[];
  selectedNewAreas?: string[];
  now?: Date;
}): Promise<ApplyAreaRefreshResult> {
  const { result, map } = await withStructuralChange(input.wikiDir, (docs) =>
    planAreaRefreshChange(input, docs),
  );
  // The plan is only empty when nothing was selected; there is then no map to
  // return and the caller's own read is already current.
  return { ...result, map: map ?? (await loadOrBuildRoutingMapReadOnly(input.wikiDir)) };
}

export type AreaRefreshAreaSummary = {
  id: string | null;
  title: string;
  documented: number;
  mapped: number;
  total: number;
};

type CommitAreaRefreshResult =
  | { ok: false; reason: "invalid-names"; issues: string[] }
  | { ok: false; reason: "stale-proposal"; message: string }
  /**
   * Publication refused a Page of the pass (ADR-0059: the checkout, the
   * stamp, or Monotone capture), so nothing was written. `message` is the
   * {@link StructuralRefusal}'s, which says what to do.
   */
  | { ok: false; reason: "refused"; message: string }
  | {
      ok: true;
      applied: Omit<ApplyAreaRefreshResult, "map">;
      /** Page count after the commit, for the caller's consolidation marker. */
      pageCount: number;
      beforeUnmapped: number;
      afterUnmapped: number;
      coverage: CoverageReport["totals"];
      areas: AreaRefreshAreaSummary[];
    };

/**
 * Commit a reviewed Refresh Areas proposal: the whole operation, from the
 * names the user edited to the Coverage the wiki ends up with.
 *
 * The sequence is the point, and it used to live in the HTTP handler. A
 * proposal is a *view over live source*, never authority supplied by the
 * caller, so the plan is rebuilt from a fresh Coverage graph and the caller's
 * token is checked against it before a single Page is written — a source or
 * wiki change since the preview refuses the commit rather than applying a plan
 * to a repository it no longer describes. Titles are validated before that,
 * because a rejected name should cost nothing.
 *
 * The graph built for the token check is then reused to classify the resulting
 * map: wiki-only Area assignments cannot change the file universe or the import
 * edges, so re-reading either would be two expensive reads for one answer.
 */
export async function commitAreaRefresh(input: {
  /** Source root: the WikiTarget half Publication resolves the anchor against. */
  cwd: string;
  wikiDir: string;
  strategy: AreaRefreshStrategy;
  /** The preview token this proposal was reviewed under. */
  token: string;
  names: NamedNewArea[];
  git?: GitPort;
  selectedAssignments?: string[];
  selectedNewAreas?: string[];
  now?: Date;
}): Promise<CommitAreaRefreshResult> {
  const issues = validateAreaNames(
    input.names.map((area, id) => ({ id, title: area.title, purpose: area.purpose })),
  );
  if (issues.length > 0) return { ok: false, reason: "invalid-names", issues };

  // The token is checked against a graph read through the same git port the
  // write uses, so a proposal is judged by the repository it will change.
  const graph = await buildCoverageGraph(
    { cwd: input.cwd, wikiDir: input.wikiDir },
    { git: input.git },
  );
  const plan = buildAreaRefreshPlan(graph, input.strategy);
  if (areaRefreshToken(plan) !== input.token) {
    return {
      ok: false,
      reason: "stale-proposal",
      message:
        "The source or wiki changed after this proposal was built. Preview Refresh Areas again.",
    };
  }

  let result: ApplyAreaRefreshResult;
  try {
    result = await applyAreaRefresh({
      wikiDir: input.wikiDir,
      plan,
      names: input.names,
      cwd: input.cwd,
      ...(input.git ? { git: input.git } : {}),
      ...(input.selectedAssignments ? { selectedAssignments: input.selectedAssignments } : {}),
      ...(input.selectedNewAreas ? { selectedNewAreas: input.selectedNewAreas } : {}),
      ...(input.now ? { now: input.now } : {}),
    });
  } catch (error) {
    // A refusal is an outcome the reviewer acts on, not an internal error:
    // its message names the remedy, and the pass wrote nothing.
    if (error instanceof StructuralRefusal) {
      return { ok: false, reason: "refused", message: error.message };
    }
    throw error;
  }
  const { map, ...applied } = result;
  const coverage = computeCoverage({
    universe: graph.report.files.map((file) => file.path),
    edges: graph.edges,
    map,
  });
  return {
    ok: true,
    applied,
    pageCount: map.pages.length,
    beforeUnmapped: plan.beforeUnmapped,
    afterUnmapped: coverage.totals.unmapped,
    coverage: coverage.totals,
    areas: coverage.areas.map((area) => ({
      id: area.overview.id,
      title: area.overview.title,
      documented: area.documented,
      mapped: area.mapped,
      total: area.total,
    })),
  };
}

/**
 * Decide the change one Area refresh makes. Pure with respect to the corpus it
 * is handed — the lock, the read, and the commit all belong to
 * {@link withStructuralChange}, so this can never commit against a stale one.
 */
async function planAreaRefreshChange(input: {
  wikiDir: string;
  plan: AreaRefreshPlan;
  names: NamedNewArea[];
  /** Source root: the WikiTarget half Publication resolves the anchor against. */
  cwd: string;
  git?: GitPort;
  selectedAssignments?: string[];
  selectedNewAreas?: string[];
  now?: Date;
}, docs: PageDoc[]): Promise<StructuralOutcome<Omit<ApplyAreaRefreshResult, "map">>> {
  const byId = new Map(
    docs
      .filter((doc): doc is PageDoc & { id: string } => doc.id !== null)
      .map((doc) => [doc.id, doc]),
  );
  const nameByKey = new Map(input.names.map((area) => [area.key, area]));
  // Every Page file on disk, not just the docs that parsed: `loadPageDocs`
  // skips a Page whose frontmatter fails the schema, and a new Area must
  // never take its slug (Publication refuses that create at the write too).
  const taken = new Set([...(await listSlugs(input.wikiDir)), ...docs.map((doc) => doc.slug)]);
  const now = input.now ?? new Date();
  const changed = new Map<PageDoc, PublicationIntent>();
  const created: ApplyAreaRefreshResult["created"] = [];
  const refreshed = new Set<string>();
  const dissolved: string[] = [];
  const newIds = new Map<string, string>();

  const selectedNew =
    input.plan.strategy === "recluster"
      ? new Set(input.plan.newAreas.map((area) => area.key))
      : new Set(input.selectedNewAreas ?? input.plan.newAreas.map((area) => area.key));

  for (const area of input.plan.newAreas) {
    if (!selectedNew.has(area.key)) continue;
    const named = nameByKey.get(area.key);
    if (!named) throw new Error(`Missing reviewed name for ${area.key}`);
    const id = newPageId(now.getTime());
    const slug = uniqueSlug(named.title, taken);
    const doc = newAreaDoc({
      wikiDir: input.wikiDir,
      area: { ...named, files: area.files },
      slug,
      id,
    });
    newIds.set(area.key, id);
    changed.set(doc, {
      kind: "area-jurisdiction",
      identity: {
        id,
        provenance: "structural",
        parent: null,
        role: "area",
        purpose: named.purpose,
        generatedBy: { agent_id: "codewiki", version: null },
      },
    });
    created.push({ id, slug, title: named.title });
  }

  let assigned = 0;
  if (input.plan.strategy === "assign") {
    const selected = new Set(
      input.selectedAssignments ??
        input.plan.assignments.map((assignment) => assignment.path),
    );
    for (const assignment of input.plan.assignments) {
      if (!selected.has(assignment.path)) continue;
      const area = byId.get(assignment.areaId);
      if (!area) throw new Error(`Area ${assignment.areaId} no longer exists`);
      addFileReference(area, assignment.path);
      recordIntent(changed, area, { kind: "area-jurisdiction" });
      refreshed.add(assignment.areaId);
      assigned++;
    }
  } else {
    for (const area of input.plan.reclusteredAreas) {
      const doc = byId.get(area.areaId);
      if (!doc) throw new Error(`Area ${area.areaId} no longer exists`);
      doc.data.references = fileReferences(area.files);
      recordIntent(changed, doc, { kind: "area-jurisdiction" });
      refreshed.add(area.areaId);
    }

    const deletedIds = new Set(
      input.plan.dissolvedAreas.map((area) => area.areaId),
    );
    for (const area of input.plan.dissolvedAreas) {
      const doc = byId.get(area.areaId);
      if (!doc) throw new Error(`Area ${area.areaId} no longer exists`);
      const nextId = successorId(area.successor, newIds);
      for (const candidate of docs) {
        if (deletedIds.has(candidate.id ?? "")) continue;
        const rewritten = nextId
          ? rewriteCrossLinkId(candidate.body, area.areaId, nextId)
          : unwrapCrossLinkId(candidate.body, area.areaId);
        const count =
          "rewritten" in rewritten ? rewritten.rewritten : rewritten.removed;
        if (count > 0) {
          candidate.body = rewritten.body;
          recordIntent(changed, candidate, { kind: "link-rebind" });
        }
        if (candidate.data.parent === area.areaId) {
          if (nextId) candidate.data.parent = nextId;
          else delete candidate.data.parent;
          recordIntent(changed, candidate, { kind: "structural-move" });
        }
      }
      dissolved.push(area.areaId);
    }
  }

  const deleteSlugs =
    input.plan.strategy === "recluster"
      ? input.plan.dissolvedAreas
          .map((area) => byId.get(area.areaId)?.slug)
          .filter((slug): slug is string => !!slug)
      : [];
  const deleted = new Set(deleteSlugs);
  const prepared = await prepareStructural(
    [...changed]
      .filter(([doc]) => !deleted.has(doc.slug))
      .map(([doc, intent]) => ({
        slug: doc.slug,
        source: joinPage(doc.data, doc.body),
        intent,
        // The bytes read under this transaction's lock, never the rebuilt
        // doc: a re-clustered Area's References are rebuilt from files, which
        // drops every `located_at` Monotone capture must judge (ADR-0059).
        prior: doc.source,
      })),
    {
      cwd: input.cwd,
      wikiDir: input.wikiDir,
      // Refresh Areas is applied only from the web app, for the person who
      // reviewed the plan (ADR-0059). P6 threads a real authority if an
      // unattended lane ever applies it.
      authority: "human",
      git: input.git,
      now: () => now,
    },
  );
  if (!prepared.ok) throw new StructuralRefusal(prepared);
  return {
    change: { write: prepared.pages, delete: deleteSlugs },
    result: {
      assigned,
      created,
      refreshed: [...refreshed],
      dissolved,
    },
  };
}
